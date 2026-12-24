import {
  type Accessor,
  createContext,
  createEffect,
  createSignal,
  on,
  onCleanup,
  useContext,
} from "solid-js";
import * as Y from "yjs";
import { api } from "#api/client.ts";
import {
  CollaborationJoinAbandoned,
  CollaborationResetRequired,
} from "#editor/collaboration.ts";
import type { PresenceEnvelope, PresenceUser } from "#realtime/protocol.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";
import {
  readStored,
  removeStored,
  storedText,
  writeStored,
} from "#utils/clientStorage.ts";
import { useCanvasCursorColor } from "./useCanvasCursorColor.ts";
import { useCosmetics } from "./useCosmetics.ts";
import { useToast } from "./useToast.ts";
import { useUserProfile } from "./useUserProfile.ts";

export type CollaborationPresenceProfile<TState> = {
  clientId: string;
  user: PresenceUser;
  state: TState | null;
};

const { cursorColorOverride } = useCanvasCursorColor();

function presenceColor(user: { id: string }): string {
  return cursorColorOverride() ?? getAvatarColor(user.id);
}

export type CollaborationSession<TPresenceState = unknown> = ReturnType<
  typeof useCollaboration<TPresenceState>
>;
const CollaborationContext = createContext<CollaborationSession | null>(null);
const [activeCollaboration, setActiveCollaboration] =
  createSignal<CollaborationSession | null>(null);

export function reportJoinFailure(error: unknown): void {
  if (error instanceof CollaborationJoinAbandoned) return;
  console.error("Could not join the collaboration room", error);
  const reason = error instanceof Error ? error.message : String(error);
  useToast().error(`Could not sync this document: ${reason}`);
}

const SYNC_TIMEOUT_MS = 20_000;
const SYNC_OFFLINE_TIMEOUT_MS = 60_000;
const SYNC_WATCHDOG_INTERVAL_MS = 500;

const CLIENT_ID_STORAGE_KEY = "vektor:collaboration-client-id";
const CLIENT_ID_LEASE_PREFIX = "vektor:collaboration-client-lease:";
const CLIENT_ID_LEASE_MS = 8_000;
const CLIENT_ID_HEARTBEAT_MS = 4_000;

// Both IDs are made on first use: Workers allows no random values while a module loads.
let pageInstance: string | undefined;
let browserClient: string | undefined;

function pageInstanceId() {
  pageInstance ??= createClientId();
  return pageInstance;
}

function browserClientId() {
  browserClient ??= claimBrowserClientId();
  return browserClient;
}

function createClientId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `collaboration:${Date.now()}:${Math.random().toString(36).slice(2)}`;
}

function clientIdLeaseKey(clientId: string) {
  return `${CLIENT_ID_LEASE_PREFIX}${clientId}`;
}

function hasActiveClientIdLease(clientId: string) {
  const lease = readStored<{ owner?: string; updatedAt?: number }>(
    clientIdLeaseKey(clientId),
  );
  if (!lease) return false;
  return (
    lease.owner !== pageInstanceId() &&
    typeof lease.updatedAt === "number" &&
    Date.now() - lease.updatedAt < CLIENT_ID_LEASE_MS
  );
}

function writeClientIdLease(clientId: string) {
  writeStored(clientIdLeaseKey(clientId), {
    owner: pageInstanceId(),
    updatedAt: Date.now(),
  });
}

function releaseClientIdLease(clientId: string) {
  const lease = readStored<{ owner?: string }>(clientIdLeaseKey(clientId));
  if (lease?.owner === pageInstanceId()) removeStored(clientIdLeaseKey(clientId));
}

function startClientIdHeartbeat(clientId: string) {
  writeClientIdLease(clientId);
  setInterval(() => {
    writeClientIdLease(clientId);
  }, CLIENT_ID_HEARTBEAT_MS);

  window.addEventListener("pagehide", () => releaseClientIdLease(clientId));
  window.addEventListener("beforeunload", () => releaseClientIdLease(clientId));
}

const CLIENT_ID_SESSION = { ...storedText, area: "session" as const };

function claimBrowserClientId() {
  if (typeof window === "undefined") {
    return createClientId();
  }

  const existing = readStored(CLIENT_ID_STORAGE_KEY, CLIENT_ID_SESSION);
  if (existing && !hasActiveClientIdLease(existing)) {
    startClientIdHeartbeat(existing);
    return existing;
  }

  const next = createClientId();
  writeStored(CLIENT_ID_STORAGE_KEY, next, CLIENT_ID_SESSION);
  startClientIdHeartbeat(next);
  return next;
}

export function provideCollaboration<TPresenceState>(
  collaboration: CollaborationSession<TPresenceState>,
) {
  setActiveCollaboration(() => collaboration as CollaborationSession);
  onCleanup(() => {
    if (activeCollaboration() === collaboration) setActiveCollaboration(null);
  });
}

export function useActiveCollaboration(): Accessor<CollaborationSession | null> {
  const injected = useContext(CollaborationContext);
  return injected ? () => injected : activeCollaboration;
}

export function useCollaboration<TPresenceState>(options: {
  spaceId: string;
  documentId: Accessor<string | undefined>;
  presenceRoomId?: Accessor<string | undefined>;
}) {
  const { spaceId, documentId } = options;
  const presenceRoomId = options.presenceRoomId ?? documentId;
  const user = useUserProfile();
  const { appearance } = useCosmetics();
  const [ydoc, setYdoc] = createSignal(new Y.Doc());
  const [localPresenceState, setLocalPresenceState] = createSignal<TPresenceState | null>(
    null,
  );
  const [presenceProfiles, setPresenceProfiles] = createSignal<
    CollaborationPresenceProfile<TPresenceState>[]
  >([]);
  const [roomPresenceProfiles, setRoomPresenceProfiles] = createSignal<
    CollaborationPresenceProfile<TPresenceState>[]
  >([]);

  const clientId = browserClientId();

  const remotePresences = new Map<string, PresenceEnvelope<TPresenceState>>();

  let leaveYjsRoom: (() => void) | null = null;
  let yjsReady: Promise<void> | null = null;
  let joinedDocumentId: string | null = null;
  let presenceHandle: {
    update: (state: TPresenceState) => void;
    leave: () => void;
  } | null = null;
  let lastPresenceState = "";
  let presenceRequested = false;
  let cancelSyncWait: (() => void) | null = null;
  let resetInFlight: Promise<void> | null = null;

  function waitForInitialSync(
    onJoin: (onSynced: () => void, onFailed: (error: Error) => void) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let elapsedMs = 0;
      let connectedMs = 0;
      let settled = false;

      function settle(error: Error | null): void {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        cancelSyncWait = null;
        if (error) reject(error);
        else resolve();
      }

      const watchdog = setInterval(() => {
        elapsedMs += SYNC_WATCHDOG_INTERVAL_MS;
        if (api.isRealtimeConnected(spaceId)) connectedMs += SYNC_WATCHDOG_INTERVAL_MS;
        const failure =
          connectedMs >= SYNC_TIMEOUT_MS
            ? "Timed out waiting for editor document sync"
            : elapsedMs >= SYNC_OFFLINE_TIMEOUT_MS
              ? "Timed out waiting for the realtime connection"
              : null;
        if (failure) settle(new Error(failure));
      }, SYNC_WATCHDOG_INTERVAL_MS);

      cancelSyncWait = () => settle(new CollaborationJoinAbandoned());

      onJoin(
        () => settle(null),
        (error) => settle(error),
      );
    });
  }

  async function joinUntilReady() {
    const currentDocumentId = documentId();
    if (!currentDocumentId) return;
    if (joinedDocumentId && joinedDocumentId !== currentDocumentId) {
      leave();
    }
    if (!leaveYjsRoom) {
      const pending = waitForInitialSync((onSynced, onFailed) => {
        const onReset = () => {
          const reset = new CollaborationResetRequired();
          if (cancelSyncWait) {
            onFailed(reset);
            return;
          }
          if (resetInFlight) return;

          const restorePresence = presenceRequested;
          leave();
          resetInFlight = joinUntilReady()
            .then(async () => {
              if (!restorePresence) return;
              presenceRequested = true;
              await setupPresence();
            })
            .catch(reportJoinFailure)
            .finally(() => {
              resetInFlight = null;
            });
        };
        leaveYjsRoom = api.joinYjsRoom(
          spaceId,
          currentDocumentId,
          ydoc(),
          onSynced,
          onFailed,
          onReset,
        );
      });
      yjsReady = pending.catch((error: unknown) => {
        if (
          !(error instanceof CollaborationJoinAbandoned) &&
          joinedDocumentId === currentDocumentId
        ) {
          leave();
        }
        throw error;
      });
      joinedDocumentId = currentDocumentId;
    }

    try {
      await yjsReady;
    } catch (error) {
      if (error instanceof CollaborationResetRequired) {
        await joinUntilReady();
        return;
      }
      throw error;
    }
  }

  function syncPresenceProfiles() {
    setPresenceProfiles(
      [...remotePresences.values()].map((p) => ({
        clientId: p.clientId,
        user: p.user,
        state: p.state,
      })),
    );
  }

  function syncRoomPresenceProfiles() {
    const localUser = user();
    setRoomPresenceProfiles([
      ...(presenceHandle && localUser
        ? [
            {
              clientId,
              user: {
                id: localUser.id,
                name: localUser.name,
                image: localUser.image,
                color: presenceColor(localUser),
                appearance: appearance(),
              },
              state: localPresenceState(),
            } satisfies CollaborationPresenceProfile<TPresenceState>,
          ]
        : []),
      ...presenceProfiles(),
    ]);
  }

  function setPresenceState(state: TPresenceState | null) {
    setLocalPresenceState(() => state);
    syncRoomPresenceProfiles();
  }

  function updatePresence(state?: TPresenceState | null) {
    if (state !== undefined) {
      setPresenceState(state);
    }
    const current = localPresenceState();
    if (!presenceHandle || current === null) return;
    const serialized = JSON.stringify(current);
    if (serialized === lastPresenceState) return;
    lastPresenceState = serialized;
    presenceHandle.update(current);
    syncRoomPresenceProfiles();
  }

  function clearPresence() {
    presenceRequested = false;
    presenceHandle?.leave();
    presenceHandle = null;
    lastPresenceState = "";
    remotePresences.clear();
    syncPresenceProfiles();
    syncRoomPresenceProfiles();
  }

  function isRemotePresence(presence: PresenceEnvelope<TPresenceState>) {
    return presence.clientId !== clientId;
  }

  async function setupPresence() {
    presenceRequested = true;
    const roomId = presenceRoomId();
    const localUser = user();
    if (!roomId || !localUser || localPresenceState() === null || presenceHandle) {
      return;
    }

    presenceHandle = api.joinPresenceRoom<TPresenceState>(
      spaceId,
      roomId,
      clientId,
      {
        id: localUser.id,
        name: localUser.name,
        image: localUser.image,
        color: presenceColor(localUser),
        appearance: appearance(),
      },
      (event) => {
        if (event.type === "presence-snapshot") {
          remotePresences.clear();
          for (const presence of event.presences) {
            if (isRemotePresence(presence)) {
              remotePresences.set(presence.clientId, presence);
            }
          }
        } else if (event.type === "presence-update") {
          if (isRemotePresence(event.presence)) {
            remotePresences.set(event.presence.clientId, event.presence);
          } else {
            remotePresences.delete(event.presence.clientId);
          }
        } else {
          remotePresences.delete(event.clientId);
        }
        syncPresenceProfiles();
        syncRoomPresenceProfiles();
      },
      localPresenceState() ?? undefined,
    );
    lastPresenceState = JSON.stringify(localPresenceState());
    syncRoomPresenceProfiles();
  }

  function leave() {
    clearPresence();
    cancelSyncWait?.();
    cancelSyncWait = null;
    leaveYjsRoom?.();
    leaveYjsRoom = null;
    yjsReady = null;
    joinedDocumentId = null;
    setYdoc(new Y.Doc());
  }
  createEffect(
    on(user, () => {
      if (presenceRequested) void setupPresence();
    }),
  );

  createEffect(
    on(documentId, (currentDocumentId, previousDocumentId) => {
      if (currentDocumentId === previousDocumentId) return;
      if (joinedDocumentId === currentDocumentId) return;
      leave();
    }),
  );

  function handleCursorColorPreferenceChange() {
    syncRoomPresenceProfiles();
    if (!presenceHandle) return;
    clearPresence();
    void setupPresence();
  }
  createEffect(on(cursorColorOverride, handleCursorColorPreferenceChange));
  createEffect(on(appearance, handleCursorColorPreferenceChange));

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", clearPresence);
    window.addEventListener("beforeunload", clearPresence);
  }

  function dispose() {
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", clearPresence);
      window.removeEventListener("beforeunload", clearPresence);
    }
    leave();
  }

  onCleanup(dispose);

  return {
    ydoc,
    localPresenceState,
    presenceProfiles,
    roomPresenceProfiles,
    joinUntilReady,
    leave,
    setupPresence,
    clearPresence,
    setPresenceState,
    updatePresence,
    dispose,
  };
}
