import { invoke } from "#core/client.ts";
import type { ChatSessionSource, StoredChatSession } from "#core/types.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

type NewThread = {
  channel: StoredChatSession;
  /** The channel's message it hangs on; null for a subagent's. */
  rootSeq: number | null;
  title: string;
  source: ChatSessionSource;
  userId: string;
  managedBy: string | null;
  runsOnMachine: boolean;
};

type ThreadRequest = Pick<NewThread, "channel" | "title" | "source" | "userId"> & {
  rootSeq: number;
};

const opening = new Map<string, Promise<StoredChatSession>>();

async function findOrCreate(request: ThreadRequest): Promise<StoredChatSession> {
  const { channel, rootSeq } = request;
  const existing = (
    await invoke(channel.spaceId, "chat.threads", { parentSessionId: channel.id })
  ).find((thread) => thread.threadRootSeq === rootSeq);
  return existing ?? createThread({ ...request, managedBy: null, runsOnMachine: false });
}

export async function createThread(request: NewThread): Promise<StoredChatSession> {
  const { channel, rootSeq, title, source, userId, managedBy, runsOnMachine } = request;
  const { spaceId } = channel;
  const thread = await invoke(
    spaceId,
    "chat.create",
    {
      session: {
        title,
        source,
        visibility: channel.visibility,
        access: channel.access,
        rolePrompt: null,
        avatar: null,
        managedBy,
        parentSessionId: channel.id,
        threadRootSeq: rootSeq,
        runsOnMachine,
      },
    },
    { userId },
  );
  if (channel.visibility === "space") {
    sendSyncEvent(spaceId, {
      topic: realtimeTopics.chat,
      data: { sessionId: thread.id, parentSessionId: channel.id, state: "created" },
    });
  }
  return thread;
}

/** The thread on a message, created if there is none; two callers at once get the same one. */
export function openThread(request: ThreadRequest): Promise<StoredChatSession> {
  const key = `${request.channel.spaceId}:${request.channel.id}:${request.rootSeq}`;
  const running = opening.get(key);
  if (running) return running;
  const thread = findOrCreate(request).finally(() => opening.delete(key));
  opening.set(key, thread);
  return thread;
}
