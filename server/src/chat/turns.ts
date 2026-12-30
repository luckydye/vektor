import { AgentTurnError } from "@vektorapp/agent";
import { createJobToken } from "#acl/jobToken.ts";
import { botPrincipal, eventAuthor } from "#acl/permissions.ts";
import type { AgentEvent } from "#agent/agent.ts";
import { runAgentTurn } from "#agent/agent.ts";
import {
  closeLocalAgentSessions,
  type LocalAgentInfo,
  resolveLocalAgent,
  runLocalAgentTurn,
} from "#agent/localAgents.ts";
import type { ScreenContext } from "#agent/tools/readScreen.ts";
import {
  CANVAS_COMMENT_SESSION_TITLE,
  CANVAS_COMMENT_SYSTEM_INSTRUCTIONS,
} from "#canvas/comments.ts";
import {
  describeDecision,
  requestApproval,
} from "#chat/approvals.ts";
import {
  accountsSection,
  authorNames,
  compactMemory,
  hydrateMessageImages,
  isAnsweredRow,
  type RoundContext,
  recentVoiceHistory,
  roundContext,
  rowsFromMessages,
  runnerPrompt,
  sessionSections,
  speakerOf,
  toModelMessage,
} from "#chat/history.ts";
import { scheduleProfileUpdate } from "#chat/profileUpdater.ts";
import { chatSubagents, isAwaited, isSubagent, subagentReport } from "#chat/subagents.ts";
import { config, getLocalOrigin, isNoAuthMode } from "#config";
import { coreTx, invoke } from "#core/client.ts";
import type {
  ChatSessionSummary,
  NewChatMessage,
  StoredChatMessage,
  StoredChatSession,
} from "#core/types.ts";
import { resolveUserAIProvider } from "#integrations/aiProvider.ts";
import { listConnectOffers } from "#integrations/oauthFlow.ts";
import { appLogger } from "#observability/logger.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { closeChat, openChatAgent } from "#runners/agents.ts";
import { agentScope, runRunnerTurn } from "#runners/chat.ts";
import type { Services } from "#services/services.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";

export type ChatRound = {
  target: number;
  events: AgentEvent[];
  listeners: Set<(event: AgentEvent) => void>;
  promise: Promise<void>;
  done: boolean;
  error: string | null;
  stopped: boolean;
  /** What a subagent's round tells the chat that started it, once it is over. */
  report: NewChatMessage | null;
  abort: () => void;
  signal: AbortSignal;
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

const loopKey = (spaceId: string, sessionId: string) => `${spaceId}:${sessionId}`;

export function chatRound(spaceId: string, sessionId: string): ChatRound | null {
  return loops.get(loopKey(spaceId, sessionId))?.round ?? null;
}

export async function requestChatApproval(
  spaceId: string,
  sessionId: string,
  request: { action: string; details: string },
  callerSignal?: AbortSignal,
): Promise<string> {
  const round = chatRound(spaceId, sessionId);
  if (!round || round.done) {
    throw new Error("No active chat turn to request approval in");
  }
  const signal = callerSignal
    ? AbortSignal.any([round.signal, callerSignal])
    : round.signal;
  const decision = await requestApproval(
    { spaceId, sessionId },
    request,
    signal,
    (event) => emitRoundEvent(round, event),
  );
  return describeDecision(decision);
}

/** Drops the loops of a space's chats, for when what ran them is gone. */
export function forgetChatLoops(spaceId: string): void {
  for (const key of loops.keys()) {
    if (key.startsWith(loopKey(spaceId, ""))) loops.delete(key);
  }
  closeLocalAgentSessions(spaceId);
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
  spaceId: string,
  session: StoredChatSession,
  seq: number,
): Promise<{ ok: true } | { ok: false; reason: "in-memory" }> {
  await stopChat(spaceId, session.id);
  const current = await invoke(spaceId, "chat.get", { sessionId: session.id });
  if (!current) throw new Error(`Chat session ${session.id} was deleted`);
  if (seq <= current.memoryThroughSeq) return { ok: false, reason: "in-memory" };
  await invoke(spaceId, "chat.revert", { sessionId: session.id, seq });
  closeChat({ spaceId, chatId: session.id });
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
  onBehalfOf?: string;
  screen?: ScreenContext;
  voiceTurn?: boolean;
  voiceContext?: string;
};

export function postChatMessage(
  services: Services,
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
  if (!loop) return appendPost(services, session, post, jobToken);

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
      seq = await appendPostRows(session, post, waiting ?? undefined);
    } finally {
      appended();
    }
    return waitForRound(
      services,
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
  services: Services,
  session: StoredChatSession,
  post: ChatPost,
  jobToken: string,
): Promise<ChatRound> {
  const seq = await appendPostRows(session, post);
  return waitForRound(
    services,
    session,
    seq,
    jobToken,
    post.screen,
    post.voiceTurn,
    post.voiceContext,
  );
}

async function appendPostRows(
  session: StoredChatSession,
  post: ChatPost,
  waiting?: { loop: ChatLoop; id: string },
): Promise<number> {
  let seq: number;
  try {
    if (waiting?.loop.stopping) {
      throw new Error("The chat was rewound before this message was posted");
    }
    if (
      await invoke(session.spaceId, "chat.isArchived", {
        archived: session.archived,
        parentSessionId: session.parentSessionId,
      })
    ) {
      throw new Error("This bot is archived; restore it before posting");
    }
    const seqs = await invoke(session.spaceId, "chat.append", {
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
            ...(post.onBehalfOf ? { onBehalfOf: post.onBehalfOf } : {}),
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
  services: Services,
  session: StoredChatSession,
  events: ChatEvent[],
  jobToken: string | null,
): Promise<number> {
  if (
    await invoke(session.spaceId, "chat.isArchived", {
      archived: session.archived,
      parentSessionId: session.parentSessionId,
    })
  ) {
    throw new Error("This bot is archived; restore it before posting events");
  }
  const seqs = await invoke(session.spaceId, "chat.append", {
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
    waitForRound(services, session, seq, jobToken).catch((error) => {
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
  services: Services,
  session: StoredChatSession,
  event: ChatEvent,
  jobToken: string | null,
): Promise<number> {
  if (session.visibility === "private" && !jobToken) {
    throw new Error("A private session's event needs the poster's job token");
  }
  return await appendChatEvents(services, session, [event], jobToken);
}

export async function postChatEvents(
  services: Services,
  session: StoredChatSession,
  events: ChatEvent[],
  jobToken: string | null,
): Promise<number> {
  if (events.length === 0) throw new Error("A chat event batch cannot be empty");
  if (session.visibility === "private" && !jobToken) {
    throw new Error("A private session's event needs the poster's job token");
  }
  return await appendChatEvents(services, session, events, jobToken);
}

export function waitForChatIdle(spaceId: string, sessionId: string): Promise<void> {
  const running = loops.get(loopKey(spaceId, sessionId))?.round;
  return running && !running.done ? running.promise : Promise.resolve();
}

function waitForRound(
  services: Services,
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
    loop.ended = runLoop(services, session.spaceId, session.id, loop);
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
        services,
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
  if (session.visibility !== "space") {
    // Everyone in the space gets it, so it does not say which private chat it is.
    if (session.source === "chat") sendSyncEvent(session.spaceId, realtimeTopics.chat);
    return;
  }
  sendSyncEvent(session.spaceId, {
    topic: realtimeTopics.chat,
    data: { sessionId: session.id, parentSessionId: session.parentSessionId, state },
  });
}

async function runLoop(
  services: Services,
  spaceId: string,
  sessionId: string,
  loop: ChatLoop,
): Promise<void> {
  const key = loopKey(spaceId, sessionId);
  let rechecked = 0;
  try {
    for (;;) {
      const session = await invoke(spaceId, "chat.get", { sessionId });
      if (!session) throw new Error(`Chat session ${sessionId} was deleted`);
      const target = await invoke(spaceId, "chat.lastUserSeq", { sessionId });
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
        report: null,
        abort: () => controller.abort(),
        signal: controller.signal,
      };
      loop.round = round;
      loop.waiters = loop.waiters.filter((waiter) => {
        if (waiter.seq > target) return true;
        waiter.resolve(round);
        return false;
      });
      announce(session, "started");

      try {
        await runRound(services, spaceId, session, round, controller.signal, loop);
      } catch (error) {
        round.error ??= error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        round.done = true;
        finish();
        announce(session, "ended");
      }

      await compactMemory(services, spaceId, sessionId).catch((error) => {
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

export const RESUME_NOTE =
  "(From Vektor: a server restart interrupted your answer to the messages above. The work you had " +
  "done before it is above; continue from where it stopped rather than starting over. Sub-agents " +
  "without a thread of their own were stopped, and shell files from the last minute may be gone; redo what you still need.)";

/** Has a chat answer a row that nobody waits for. */
function wakeChat(services: Services, session: StoredChatSession, seq: number): void {
  const { spaceId, id: sessionId } = session;
  const jobToken = createJobToken(spaceId, session.createdBy, { app: "agent" });
  waitForRound(services, session, seq, jobToken).catch((error) => {
    appLogger.error("Waking a chat failed", { spaceId, sessionId, error });
  });
}

export async function resumeChatTurns(
  services: Services,
  spaceId: string,
  sessionIds: string[],
): Promise<void> {
  for (const sessionId of sessionIds) {
    const session = await invoke(spaceId, "chat.get", { sessionId });
    if (!session) continue;
    wakeChat(services, session, await invoke(spaceId, "chat.lastUserSeq", { sessionId }));
  }
}

const partialText = (events: AgentEvent[]) =>
  events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");

async function saveShellSnapshot(
  spaceId: string,
  sessionId: string,
  snapshot: Uint8Array,
): Promise<void> {
  await invoke(spaceId, "chat.saveShellSnapshot", {
    sessionId,
    snapshot: Buffer.from(snapshot).toString("base64"),
  });
}

async function runRound(
  services: Services,
  spaceId: string,
  session: StoredChatSession,
  round: ChatRound,
  signal: AbortSignal,
  loop: ChatLoop,
): Promise<void> {
  const rows = await invoke(spaceId, "chat.listAfter", {
    sessionId: session.id,
    afterSeq: session.memoryThroughSeq,
  });
  const batch = rows.filter(
    (row) => row.seq > session.repliedThroughSeq && row.seq <= round.target,
  );
  const latest = batch.filter(isAnsweredRow).at(-1) as StoredChatMessage;
  const names = await authorNames(services.identity, spaceId, rows);
  const restored = rows.filter(
    (row) => row.seq > round.target && (row.metadata.interrupted || row.metadata.restart),
  );
  const screen = loop.screens.get(round.target);
  loop.screens.delete(round.target);
  const voiceTurn = loop.voiceTurns.delete(round.target);
  const voiceContext = loop.voiceContexts.get(round.target);
  loop.voiceContexts.delete(round.target);
  const allHistory = rows.filter(
    (row) => row.seq <= round.target || restored.includes(row),
  );
  const history = voiceTurn ? recentVoiceHistory(allHistory) : allHistory;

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
      await invoke(spaceId, "chat.append", {
        sessionId: session.id,
        messages: rowsOfStep.map((row) => ({ ...row, pending: true })),
      });
      if (snapshot) await saveShellSnapshot(spaceId, session.id, snapshot);
    });
    saving.catch(() => {});
  };

  const answer = async (context: RoundContext) => {
    const isPrivate = session.visibility === "private";
    const canvasComment = isPrivate && session.title === CANVAS_COMMENT_SESSION_TITLE;
    const accountsOf = isPrivate ? context.ownerId : speakerOf(batch);
    const [userProfile, integrations, provider, sections] = await Promise.all([
      isPrivate
        ? invoke(spaceId, "preferences.profile", {
            userId: context.ownerId,
          })
        : null,
      accountsOf ? invoke(spaceId, "oauth.list", { userId: accountsOf }) : [],
      resolveUserAIProvider(services.fetch, spaceId, context.ownerId),
      sessionSections(services.identity, spaceId, session, context, names),
    ]);
    const connectedProviders = integrations.map((integration) => integration.provider);
    const connectable = canvasComment
      ? []
      : await listConnectOffers(spaceId, connectedProviders);
    const subagents = isSubagent(session)
      ? null
      : context.bot
        ? chatSubagents({
            session,
            channel: context.channel,
            ownerId: context.ownerId,
            openOnRunner: (create) =>
              openChatAgent(services.fetch, agentScope(context), create),
            post: (thread, text) =>
              postChatMessage(
                services,
                thread,
                {
                  authorId: botPrincipal(context.channel.id),
                  fromBot: context.channel.id,
                  onBehalfOf: accountsOf ?? undefined,
                  text,
                  attachments: [],
                  imageAttachments: [],
                  documentId: latest.metadata.documentId,
                  timeZone: latest.metadata.timeZone,
                },
                context.jobToken,
              ),
            isRunning: (threadId) => isChatRunning(spaceId, threadId),
            stop: (threadId) => cancelChatRound(spaceId, threadId),
            onError: (error, threadId) =>
              appLogger.error("A message to a subagent failed", {
                spaceId,
                sessionId: threadId,
                error,
              }),
            signal,
          })
        : undefined;
    const speaker = accountsOf && (names.get(accountsOf) ?? accountsOf);
    const sectionText = [
      sections,
      canvasComment ? CANVAS_COMMENT_SYSTEM_INSTRUCTIONS : "",
      isPrivate
        ? ""
        : accountsSection(
            speaker,
            connectedProviders,
            connectable.map((offer) => offer.label),
          ),
    ]
      .filter(Boolean)
      .join("\n\n");
    const messages = await hydrateMessageImages(
      spaceId,
      history.map((row) =>
        toModelMessage(row, names, row.seq > session.repliedThroughSeq),
      ),
    );
    const shellSnapshot = await invoke(spaceId, "chat.shellSnapshot", {
      sessionId: session.id,
    });
    const result = await runAgentTurn(services, {
      chatId: session.id,
      messages,
      userProfile: userProfile ?? undefined,
      sessionSections: sectionText || undefined,
      timeZone: latest.metadata.timeZone,
      connectedProviders,
      connectOffers: accountsOf
        ? connectable.map((offer) =>
            isPrivate ? offer : { ...offer, userId: accountsOf },
          )
        : [],
      canApprove: !isPrivate && !isSubagent(session),
      provider,
      userId: isPrivate || connectedProviders.length ? accountsOf : null,
      apiUrl: getLocalOrigin(),
      spaceId,
      documentId: latest.metadata.documentId,
      skipDocumentContext: canvasComment,
      jobToken:
        accountsOf && !isPrivate
          ? createJobToken(spaceId, context.principal, { app: "agent" }, { accountsOf })
          : context.jobToken,
      shellSnapshot,
      idAliases: latest.metadata.idAliases,
      screen,
      voiceTurn,
      voiceContext,
      subagents,
      signal,
      onEvent: (event) => emitRoundEvent(round, event),
      onStep: (step) =>
        saveStep(
          rowsFromMessages(step.messages.slice(written.messages), round.events),
          { messages: step.messages.length },
          step.shellSnapshot,
        ),
    });
    return {
      rows: rowsFromMessages(result.messages.slice(written.messages), round.events),
      shellSnapshot: result.shellSnapshot,
    };
  };

  const answerOnRunner = (context: RoundContext, runner: string) =>
    runRunnerTurn(services, {
      session,
      runner,
      scope: agentScope(context),
      prompt: runnerPrompt(session, context.channel.title, { history, batch }, names),
      signal,
      onEvent: (event) => emitRoundEvent(round, event),
      onRows: (rowsOfStep) => saveStep(rowsOfStep, { messages: 0 }, null),
    });

  const answerOnLocalAgent = async (context: RoundContext, agent: LocalAgentInfo) => {
    const isPrivate = session.visibility === "private";
    const accountsOf = isPrivate ? context.ownerId : speakerOf(batch);
    const [spaceSystemPromptRaw, integrations] = await Promise.all([
      invoke(spaceId, "preferences.get", {
        key: spacePreferenceKeys.aiSystemPrompt,
      }),
      accountsOf ? invoke(spaceId, "oauth.list", { userId: accountsOf }) : [],
    ]);
    const spaceSystemPrompt = spaceSystemPromptRaw?.trim();
    const connectedProviders = integrations.map((integration) => integration.provider);
    const connectable = await listConnectOffers(spaceId, connectedProviders);
    const connectOffers = accountsOf
      ? connectable.map((offer) =>
          isPrivate ? offer : { ...offer, userId: accountsOf },
        )
      : [];
    const documentId = latest.metadata.documentId;
    const basePrompt = runnerPrompt(
      session,
      context.bot?.name ?? "Vektor",
      { history, batch },
      names,
    );
    const intro = [
      "You are the AI assistant inside a local Vektor space. Use ONLY the configured MCP tools (`vektor` and any installed space extension MCP servers) to work in this space. Their `bash` and `javascript` run in a sandbox; that is where files and scripts belong. Do not use local filesystem or shell tools.",
      context.bot?.rolePrompt?.trim()
        ? `## Bot Role (${context.bot.name})\n${context.bot.rolePrompt.trim()}`
        : "",
      spaceSystemPrompt ? `## Space Instructions\n${spaceSystemPrompt}` : "",
      documentId
        ? `## Current document\nThe user is currently viewing document ID \`${documentId}\`.`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    const next = documentId
      ? `[Current document ID: ${documentId}]\n\n${basePrompt.next}`
      : basePrompt.next;
    return runLocalAgentTurn(services, {
      agent,
      spaceId,
      session,
      jobToken: context.jobToken,
      canApprove: !isSubagent(session),
      connectOffers,
      prompt: { first: `${intro}\n\n${basePrompt.first}`, next },
      signal,
      onEvent: (event) => emitRoundEvent(round, event),
      onRows: (rowsOfStep) => saveStep(rowsOfStep, { messages: 0 }, null),
    });
  };

  let closing: NewChatMessage[];
  let finalShellSnapshot: Uint8Array | null = null;
  try {
    const context = await roundContext(services, spaceId, session, loop.jobToken);
    if (session.runner) {
      closing = await answerOnRunner(context, session.runner);
    } else {
      let localAgent: LocalAgentInfo | null = null;
      if (isNoAuthMode()) {
        const connections = await invoke(spaceId, "oauth.list", {
          userId: context.ownerId,
        });
        const hasOtherModel =
          Boolean(config().AI_ENABLED) ||
          connections.some((connection) => Boolean(connection.aiModel));
        localAgent = await resolveLocalAgent(spaceId, hasOtherModel);
      }
      if (localAgent) {
        closing = await answerOnLocalAgent(context, localAgent);
      } else {
        const answered = await answer(context);
        closing = answered.rows;
        finalShellSnapshot = answered.shellSnapshot;
      }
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
  if (finalShellSnapshot)
    await saveShellSnapshot(spaceId, session.id, finalShellSnapshot);
  const chat = isSubagent(session)
    ? await invoke(spaceId, "chat.get", { sessionId: session.managedBy as string })
    : null;
  const report = subagentReport(
    session,
    batch,
    [...steps, ...closing],
    round.error ? "failed" : round.stopped ? "stopped" : "finished",
  );
  round.report = report;
  // Together with the answer, so that a restart in between cannot lose the report.
  const reportSeq = await coreTx(spaceId, { userId: session.createdBy }, async (tx) => {
    await tx("chat.settlePending", { sessionId: session.id });
    await tx("chat.append", { sessionId: session.id, messages: closing });
    await tx("chat.updateState", {
      sessionId: session.id,
      repliedThroughSeq: round.target,
    });
    if (!chat || isAwaited(session.id)) return;
    return (await tx("chat.append", { sessionId: chat.id, messages: [report] })).at(-1);
  });
  if (chat && reportSeq !== undefined) {
    if (report.metadata?.quiet) announce(chat, "posted");
    else wakeChat(services, chat, reportSeq);
  }

  if (session.visibility === "private" && !isSubagent(session) && !round.error) {
    scheduleProfileUpdate(services, {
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

export function withRunning<T extends ChatSessionSummary>(
  session: T,
): T & { running: boolean; queued: string[] } {
  return {
    ...session,
    running: isChatRunning(session.spaceId, session.id),
    queued: chatQueue(session.spaceId, session.id),
  };
}
