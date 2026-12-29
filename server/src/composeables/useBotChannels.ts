import { type Accessor, createMemo } from "solid-js";
import { channelOfBotPrincipal, sourceOfEventAuthor } from "#acl/permissions.ts";
import { api, type ChatSession, type CurrentUser, type User } from "#api/client.ts";
import type { PublicUserAppearance } from "#cosmetics/types.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import { useQuery, useQueryClient } from "./query.ts";
import { useCosmetics } from "./useCosmetics.ts";
import { usePersistedState } from "./usePersistedState.ts";
import { useSpace } from "./useSpace.ts";
import { useSync } from "./useSync.ts";
import { useUserProfile } from "./useUserProfile.ts";

function useChatSync(spaceId: Accessor<string | null>) {
  const queryClient = useQueryClient();
  useSync(spaceId, [realtimeTopics.chat], () => {
    void queryClient.invalidateQueries({ queryKey: ["chat-channels", spaceId()] });
    void queryClient.invalidateQueries({ queryKey: ["chat-threads", spaceId()] });
  });
}

export function useBotChannels() {
  const { currentSpaceId } = useSpace();
  useChatSync(currentSpaceId);
  const { data } = useQuery<ChatSession[]>({
    queryKey: createMemo(() => ["chat-channels", currentSpaceId()]),
    queryFn: async () => await api.chatSessions.list(currentSpaceId() as string),
    initialData: async () => {
      const spaceId = currentSpaceId();
      return spaceId ? api.chatSessions.getCached(spaceId) : undefined;
    },
    subscribe: (callback) => {
      const spaceId = currentSpaceId();
      if (!spaceId) return () => {};
      return api.chatSessions.subscribeCached(spaceId, callback);
    },
    enabled: createMemo(() => !!currentSpaceId()),
  });
  return data;
}

const RECENT_THREADS = 5;

export function useChatThreads(channelId: Accessor<string | null>) {
  const { currentSpaceId } = useSpace();
  useChatSync(currentSpaceId);
  const { data } = useQuery<ChatSession[]>({
    queryKey: createMemo(() => ["chat-threads", currentSpaceId(), channelId()]),
    queryFn: async () =>
      await api.chatSessions.threads(currentSpaceId() as string, channelId() as string),
    enabled: createMemo(() => !!currentSpaceId() && !!channelId()),
  });
  return {
    byId: createMemo(() => new Map((data() ?? []).map((thread) => [thread.id, thread]))),
    /** Each with the latest first, as the server lists them. */
    groups: createMemo(() => {
      const threads = data() ?? [];
      const finished = threads.filter((thread) => !thread.running);
      return {
        running: threads.filter((thread) => thread.running),
        recent: finished.slice(0, RECENT_THREADS),
        older: finished.slice(RECENT_THREADS),
      };
    }),
    /** The threads on a message; a subagent's hangs on none. */
    byRootSeq: createMemo(
      () =>
        new Map(
          (data() ?? []).flatMap((thread) =>
            thread.threadRootSeq === null
              ? []
              : [[thread.threadRootSeq, thread] as const],
          ),
        ),
    ),
  };
}

export function useChatPeople() {
  const { currentSpaceId } = useSpace();
  const { data: members } = useQuery<User[]>({
    queryKey: createMemo(() => ["space-users", currentSpaceId()]),
    queryFn: async () => await api.users.get(currentSpaceId() as string),
    enabled: createMemo(() => !!currentSpaceId()),
  });
  const { data: me } = useQuery<CurrentUser>({
    queryKey: ["current_user"],
    queryFn: () => api.users.me(),
  });
  const channels = useBotChannels();
  const profile = useUserProfile();
  const { appearance } = useCosmetics();
  const viewer = createMemo((): ChatAuthor | undefined => {
    const own = profile() ?? me();
    return own && { ...own, appearance: appearance() };
  });
  const byId = createMemo(
    () => new Map((members() ?? []).map((user) => [user.id, user])),
  );
  return {
    currentUserId: createMemo(() => me()?.id ?? null),
    authorOf: (id: string): ChatAuthor | undefined => {
      const source = sourceOfEventAuthor(id);
      if (source) return { name: source, event: true };
      const channelId = channelOfBotPrincipal(id);
      if (!channelId) return id === me()?.id ? viewer() : byId().get(id);
      const channel = channels()?.find((candidate) => candidate.id === channelId);
      return channel && { name: channel.title, bot: { avatar: channel.avatar } };
    },
  };
}

export type ChatAuthor = {
  name: string;
  image?: string | null;
  email?: string | null;
  appearance?: PublicUserAppearance;
  bot?: { avatar: string | null };
  event?: true;
};

export type BotDraft = {
  title: string;
  avatar: string;
  rolePrompt: string;
  visibility: "space" | "private";
};

export function useBotActions() {
  const { currentSpaceId } = useSpace();
  const queryClient = useQueryClient();
  const spaceId = () => {
    const id = currentSpaceId();
    if (!id) throw new Error("No active space selected");
    return id;
  };
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["chat-channels", currentSpaceId()] });
    queryClient.invalidateQueries({ queryKey: ["chat-threads", currentSpaceId()] });
  };

  return {
    async create(draft: BotDraft): Promise<string> {
      const id = await api.chatSessions.create(spaceId(), {
        visibility: draft.visibility,
        title: draft.title,
        avatar: draft.avatar || undefined,
        rolePrompt: draft.rolePrompt || undefined,
      });
      refresh();
      return id;
    },
    async update(botId: string, draft: BotDraft): Promise<void> {
      await api.chatSessions.update(spaceId(), botId, {
        title: draft.title,
        avatar: draft.avatar || null,
        rolePrompt: draft.rolePrompt || null,
        visibility: draft.visibility,
      });
      refresh();
    },
    async decideApproval(
      sessionId: string,
      id: string,
      approved: boolean,
    ): Promise<void> {
      await api.chatSessions.decideApproval(spaceId(), sessionId, id, approved);
    },
    async applyRoleProposal(sessionId: string, callId: string): Promise<void> {
      await api.chatSessions.applyRoleProposal(spaceId(), sessionId, callId);
      refresh();
    },
    async remove(botId: string): Promise<void> {
      await api.chatSessions.delete(spaceId(), botId);
      refresh();
    },
    async archive(botId: string): Promise<void> {
      await api.chatSessions.update(spaceId(), botId, { archived: true });
      refresh();
    },
    async restore(botId: string): Promise<void> {
      await api.chatSessions.update(spaceId(), botId, { archived: false });
      refresh();
    },
    async openThread(channelId: string, rootSeq: number): Promise<string> {
      const id = await api.chatSessions.create(spaceId(), {
        parentSessionId: channelId,
        threadRootSeq: rootSeq,
      });
      refresh();
      return id;
    },
  };
}

export function useBotOrder() {
  const { currentSpaceId } = useSpace();
  const { value: order, commit } = usePersistedState<string[]>({
    key: () => (currentSpaceId() ? `bot-order:${currentSpaceId()}` : null),
    fallback: [],
    parse: (raw) => {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.every((item) => typeof item === "string")
        ? parsed
        : null;
    },
  });

  function sortChannels(channels: ChatSession[]): ChatSession[] {
    const saved = order();
    if (saved.length === 0) return channels;
    const indexById = new Map(saved.map((id, index) => [id, index]));
    return [...channels].sort((a, b) => {
      const indexA = indexById.get(a.id) ?? Number.POSITIVE_INFINITY;
      const indexB = indexById.get(b.id) ?? Number.POSITIVE_INFINITY;
      return indexA - indexB;
    });
  }

  function reorder(
    channels: ChatSession[],
    botId: string,
    targetBotId: string,
    placement: "before" | "after",
  ) {
    if (botId === targetBotId) return;
    const ids = sortChannels(channels)
      .map((channel) => channel.id)
      .filter((id) => id !== botId);
    const targetIndex = ids.indexOf(targetBotId);
    if (targetIndex === -1) return;
    ids.splice(placement === "before" ? targetIndex : targetIndex + 1, 0, botId);
    commit(ids);
  }

  return { order, sortChannels, reorder };
}
