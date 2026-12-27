import { type Accessor, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { type AIChatMessage, api } from "#api/client.ts";
import type { ChatSessionHandle } from "#composeables/useChatSession.ts";
import { useQuery, useQueryClient } from "./query.ts";
import { integrationsQueryKey } from "./useIntegrationAIModel.ts";

type ConnectRequest = NonNullable<AIChatMessage["connect"]>;

/** `other` is somebody else's to connect. */
export type ConnectStatus = "open" | "waiting" | "connected" | "other";

export type ChatConnections = {
  status: (request: ConnectRequest) => ConnectStatus;
  error: (request: ConnectRequest) => string | null;
  connect: (request: ConnectRequest) => void;
};

/** Connects accounts a bot asked for, and lets it continue once the person is back. */
export function useChatConnections(
  chat: ChatSessionHandle,
  currentUserId: Accessor<string | null>,
): ChatConnections {
  const queryClient = useQueryClient();
  const [waiting, setWaiting] = createSignal<
    (ConnectRequest & { spaceId: string; sessionId: string }) | null
  >(null);
  const [failure, setFailure] = createSignal<{
    provider: string;
    message: string;
  } | null>(null);

  const isAsked = createMemo(() =>
    chat.messages.some((message) => message.connect?.userId === currentUserId()),
  );
  const { data } = useQuery({
    queryKey: createMemo(() => integrationsQueryKey(chat.currentSpaceId())),
    queryFn: () => api.integrations.get(chat.currentSpaceId() as string),
    enabled: createMemo(() => !!chat.currentSpaceId() && isAsked()),
  });
  const connected = createMemo(
    () =>
      new Set(
        (data()?.connections ?? [])
          .filter((connection) => connection.connected)
          .map((connection) => connection.provider),
      ),
  );

  let isChecking = false;
  async function check(): Promise<void> {
    const asked = waiting();
    if (!asked || isChecking) return;
    isChecking = true;
    try {
      const { connection } = await api.integrations.getByProvider(
        asked.spaceId,
        asked.provider,
      );
      if (!connection.connected || waiting() !== asked) return;
      setWaiting(null);
      queryClient.invalidateQueries({ queryKey: integrationsQueryKey(asked.spaceId) });
      if (chat.sessionId() !== asked.sessionId) return;
      void chat.sendMessage({
        markdown: `I connected ${asked.label}. Continue with what I asked for.`,
      });
    } catch (error) {
      setFailure({
        provider: asked.provider,
        message:
          error instanceof Error ? error.message : "Could not check the connection",
      });
    } finally {
      isChecking = false;
    }
  }

  onMount(() => {
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    onCleanup(() => window.removeEventListener("focus", onFocus));
  });

  return {
    status(request) {
      if (request.userId !== currentUserId()) return "other";
      if (connected().has(request.provider)) return "connected";
      const asked = waiting();
      return asked?.provider === request.provider && asked.sessionId === chat.sessionId()
        ? "waiting"
        : "open";
    },
    error: (request) => {
      const failed = failure();
      return failed?.provider === request.provider ? failed.message : null;
    },
    connect(request) {
      const spaceId = chat.currentSpaceId();
      const sessionId = chat.sessionId();
      if (!spaceId || !sessionId) throw new Error("No chat is open");
      setFailure(null);
      setWaiting({ ...request, spaceId, sessionId });
      window.open(
        api.integrations.startUrl(spaceId, request.provider),
        "_blank",
        "noopener",
      );
    },
  };
}
