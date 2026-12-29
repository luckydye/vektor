import { useNavigate } from "@solidjs/router";
import { createMemo, createSignal } from "solid-js";
import { api } from "#api/client.ts";
import { config, isNoAuthMode } from "#config";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";
import { useQuery } from "./query.ts";
import { useBotActions, useBotChannels } from "./useBotChannels.ts";
import { useDocuments } from "./useDocuments.ts";
import { useExtensionDrafts } from "./useExtensionDrafts.ts";
import { useExtensions } from "./useExtensions.ts";
import { integrationsQueryKey } from "./useIntegrationAIModel.ts";
import { useSpace } from "./useSpace.ts";
import { useSpaceLayout } from "./useSpaceLayout.ts";

/** Goes to the bot with the first message, which only says what the space is for. */
const FIRST_MESSAGE_CONTEXT = `This is the first message in a new, empty space; it says what the space is for.
Set up a first version right away instead of asking questions, in the language of the message:
- For something to track, plan or manage: create the database it works on, then build an app on it with
  the \`app\` recipe. Give its route the "standalone" and "home" placements, and let the app add entries.
- For knowledge, notes or writing: create a few starter documents instead, sorted into categories.
Invent no data. End with two or three sentences: what you made, what you assumed, and the next step.
For an app that step is "Add to space" at the top of its panel.`;

/** Whether the space has anything in it yet, and getting a bot to set it up. */
export function useSpaceStart() {
  const navigate = useNavigate();
  const { currentSpace, currentSpaceId } = useSpace();
  const {
    documents,
    isLoading: documentsLoading,
    error: documentsError,
  } = useDocuments();
  const channels = useBotChannels();
  const { isLoaded: extensionsLoaded } = useExtensions();
  const { sidebarApps } = useSpaceLayout();
  const drafts = useExtensionDrafts();
  const actions = useBotActions();
  const [isStarting, setIsStarting] = createSignal(false);

  const isEmpty = createMemo(
    () =>
      !documentsLoading() &&
      !documentsError() &&
      documents().length === 0 &&
      channels()?.length === 0 &&
      extensionsLoaded() &&
      sidebarApps().length === 0 &&
      drafts().length === 0,
  );

  const instanceHasModel = Boolean(config().AI_ENABLED);
  const { data: integrations } = useQuery({
    queryKey: createMemo(() => integrationsQueryKey(currentSpaceId())),
    queryFn: () => api.integrations.get(currentSpaceId() as string),
    enabled: createMemo(() => !instanceHasModel && !!currentSpaceId() && isEmpty()),
  });
  const { data: localAgents } = useQuery({
    queryKey: () => ["local-agents"] as const,
    queryFn: () => api.localAgents.list(),
    enabled: createMemo(() => !instanceHasModel && isNoAuthMode() && isEmpty()),
  });

  async function start(text: string, botName: string) {
    const spaceId = currentSpaceId();
    if (!spaceId) throw new Error("No space selected");
    if (isStarting()) return;
    setIsStarting(true);
    try {
      const botId = await actions.create({
        title: botName,
        avatar: "",
        rolePrompt: "",
        visibility: "space",
      });
      await api.chatSessions.post(spaceId, botId, text, FIRST_MESSAGE_CONTEXT);
      navigate(`/bots/${botId}`);
    } finally {
      setIsStarting(false);
    }
  }

  return {
    /** Stays true while the first bot is being created, so the page does not change under it. */
    isShown: createMemo(() => isEmpty() || isStarting()),
    isStarting,
    /** Undefined until the user's own model connections are known. */
    hasModel: createMemo(() => {
      if (instanceHasModel) return true;
      const integrationReady = integrations()?.connections.some(
        ({ connected, aiModel }) => connected && !!aiModel,
      );
      if (integrationReady) return true;
      if (isNoAuthMode()) {
        const pref = currentSpace()?.preferences?.[spacePreferenceKeys.localAgent];
        if (pref !== "none") {
          const detected = localAgents()?.agents;
          if (detected === undefined) return undefined;
          if (pref ? detected.some((agent) => agent.id === pref) : detected.length > 0) {
            return true;
          }
        }
      }
      return integrationReady;
    }),
    start,
  };
}
