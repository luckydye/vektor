import type { AgentEvent as AgentTurnEvent } from "@vektorapp/agent";
import { invoke } from "#core/client.ts";
import type {
  ChatSessionSource,
  NewChatMessage,
  StoredChatSession,
} from "#core/types.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import type { PromptResult } from "#runners/contract.ts";

type NewThread = {
  channel: StoredChatSession;
  /** The channel's message it hangs on; null for a subagent's. */
  rootSeq: number | null;
  title: string;
  source: ChatSessionSource;
  userId: string;
  managedBy: string | null;
};

type ThreadRequest = Omit<NewThread, "rootSeq" | "managedBy"> & { rootSeq: number };

const opening = new Map<string, Promise<StoredChatSession>>();

async function findOrCreate(request: ThreadRequest): Promise<StoredChatSession> {
  const { channel, rootSeq } = request;
  const existing = (
    await invoke(channel.spaceId, "chat.threads", { parentSessionId: channel.id })
  ).find((thread) => thread.threadRootSeq === rootSeq);
  return existing ?? createThread({ ...request, managedBy: null });
}

export async function createThread(request: NewThread): Promise<StoredChatSession> {
  const { channel, rootSeq, title, source, userId, managedBy } = request;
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

/** Writes a runner agent's work on a task into a thread while it happens. */
export function agentTranscript(thread: StoredChatSession, agent: string, task: string) {
  let text = "";
  let unsaved: NewChatMessage[] = [];
  let saving: Promise<void> = Promise.resolve();

  const save = () => {
    saving = saving.then(async () => {
      if (unsaved.length === 0) return;
      const messages = unsaved;
      unsaved = [];
      await invoke(thread.spaceId, "chat.append", { sessionId: thread.id, messages });
      sendSyncEvent(
        thread.spaceId,
        thread.visibility === "space"
          ? {
              topic: realtimeTopics.chat,
              data: {
                sessionId: thread.id,
                parentSessionId: thread.parentSessionId,
                state: "agent",
              },
            }
          : realtimeTopics.chat,
      );
    });
    // `finish` reports it.
    saving.catch(() => {});
  };
  const endText = () => {
    if (text.trim()) {
      unsaved.push({ role: "assistant", content: text, metadata: { agent } });
    }
    text = "";
  };

  unsaved.push({ role: "user", content: task, metadata: { agent } });
  save();

  return {
    add(event: AgentTurnEvent) {
      if (event.type === "text") {
        text += event.text;
      } else if (event.type === "tool_call") {
        endText();
        unsaved.push({
          role: "assistant",
          content: "",
          metadata: {
            agent,
            tool_calls: [
              {
                id: event.toolCallId,
                type: "function",
                function: { name: event.toolName, arguments: event.toolArguments },
              },
            ],
          },
        });
        save();
      } else if (event.type === "tool_result") {
        endText();
        unsaved.push({
          role: "tool",
          content: event.content,
          metadata: {
            agent,
            tool_call_id: event.toolCallId,
            toolName: event.toolName,
            ...(event.isError ? { isError: true } : {}),
          },
        });
        save();
      }
    },
    async finish({ stopReason, error }: PromptResult) {
      endText();
      if (stopReason === "cancelled") {
        unsaved.push({
          role: "assistant",
          content: "Stopped.",
          metadata: { agent, stopped: true },
        });
      } else if (stopReason === "error") {
        unsaved.push({
          role: "assistant",
          content: error ?? "The runner agent failed.",
          metadata: { agent, isError: true },
        });
      }
      save();
      await saving;
    },
  };
}
