import { createMemo } from "solid-js";
import { channelOfBotPrincipal } from "#acl/permissions.ts";
import { type AuditLog, api } from "#api/client.ts";
import { documentTitle } from "#documents/title.ts";
import { t } from "#utils/lang.ts";
import { spacePath } from "#utils/spaceAddress.ts";
import { userDisplayName } from "#utils/userDisplay.ts";
import { access, type MaybeAccessor, useQuery } from "./query.ts";
import { useBotChannels } from "./useBotChannels.ts";
import { useDocuments } from "./useDocuments.ts";
import { useSpace } from "./useSpace.ts";

interface ActivityUser {
  id: string;
  name: string;
  email?: string;
  image?: string | null;
}

export function useSpaceActivity(
  spaceId: MaybeAccessor<string>,
  lang: string,
  limit: MaybeAccessor<number> = 10,
) {
  const { currentSpace } = useSpace();
  const { documents } = useDocuments();
  const botChannels = useBotChannels();

  const {
    data,
    isPending: isLoading,
    error: queryError,
  } = useQuery({
    queryKey: createMemo(() => ["space_activity", access(spaceId), access(limit)]),
    queryFn: async () => {
      const id = access(spaceId);
      const [logsData, membersData] = await Promise.all([
        api.auditLogs.get(id, { limit: access(limit) }),
        api.spaceMembers.get(id),
      ]);

      const activities = logsData.auditLogs;

      const usersMap = new Map<string, ActivityUser>();
      for (const member of membersData) {
        if (member.user) usersMap.set(member.user.id, member.user);
      }

      return { activities, usersMap };
    },
  });

  const documentsById = createMemo(
    () => new Map(documents().map((document) => [document.id, document])),
  );

  const botNames = createMemo(
    () => new Map((botChannels() ?? []).map((channel) => [channel.id, channel.title])),
  );

  function getUser(userId?: string | null): ActivityUser | undefined {
    if (!userId) return undefined;
    return data()?.usersMap.get(userId);
  }

  function getUserName(userId?: string | null): string {
    if (userId) {
      const botChannelId = channelOfBotPrincipal(userId);
      if (botChannelId) return botNames().get(botChannelId) ?? userId;
    }
    return userDisplayName(getUser(userId), userId, lang);
  }

  function getDocumentName(docId: string): string {
    if (docId === access(spaceId)) return t("Home", lang);
    const document = documentsById().get(docId);
    return document ? documentTitle(document, lang) : t("Unknown document", lang);
  }

  function getDocumentHref(docId: string): string {
    if (docId === access(spaceId)) return spacePath(currentSpace()?.slug, "/");
    return spacePath(currentSpace()?.slug, `/doc/${docId}`);
  }

  return {
    activities: createMemo<AuditLog[]>(() => data()?.activities ?? []),
    isLoading,
    error: createMemo(() => queryError()?.message ?? null),
    getUser,
    getUserName,
    getDocumentName,
    getDocumentHref,
  };
}
