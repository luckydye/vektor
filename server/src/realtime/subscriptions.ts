import { isAccessDenied, verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { invoke } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import type { AccessServices } from "#services/services.ts";
import { catchUpSince, headSyncCursor, type SyncCatchUp } from "./changeLog.ts";
import { type RealtimeEventEnvelope, subscribeToSyncEvents } from "./events.ts";
import {
  isDocumentCommentsRealtimeTopic,
  isDocumentRealtimeTopic,
  isSeriesRealtimeTopic,
  isWorkflowRunRealtimeTopic,
  type RealtimeSocket,
  type RealtimeSubscribePayload,
  realtimeTopics,
  type SyncCursor,
  WsMsgType,
  wsDecodeJson,
  wsEncode,
} from "./protocol.ts";

const realtimeSpaceTopics = new Set<string>([
  realtimeTopics.acl,
  realtimeTopics.categories,
  realtimeTopics.categoryDocuments,
  realtimeTopics.documentTree,
  realtimeTopics.documents,
  realtimeTopics.extensions,
  realtimeTopics.properties,
  realtimeTopics.spaceEvents,
  realtimeTopics.workflowRuns,
  realtimeTopics.chat,
]);

type TopicAccess = "allowed" | "denied" | "unknown";

export class TopicSubscriptions {
  private readonly topics = new Set<string>();
  private readonly off: () => void;

  constructor(
    readonly services: AccessServices,
    private readonly spaceId: string,
    private readonly userId: string | null,
    private readonly websocket: RealtimeSocket,
  ) {
    this.off = subscribeToSyncEvents((event) => this.forward(event));
  }

  async handle(type: WsMsgType, payload: Uint8Array): Promise<boolean> {
    if (type !== WsMsgType.Subscribe && type !== WsMsgType.Unsubscribe) {
      return false;
    }

    const { topics, cursor } = wsDecodeJson<RealtimeSubscribePayload>(payload);

    if (type === WsMsgType.Unsubscribe) {
      for (const topic of topics) this.topics.delete(topic);
      return true;
    }

    const hasSpaceRole = this.spaceRoleResolver();
    const authorized = new Set<string>();
    for (const topic of topics) {
      if ((await this.authorize(topic, hasSpaceRole)) === "allowed") {
        authorized.add(topic);
      }
    }

    if (authorized.size !== topics.length) {
      this.websocket.send(
        wsEncode(WsMsgType.Error, {
          message: "One or more realtime topics are forbidden",
        }),
      );
    }

    for (const topic of authorized) this.topics.add(topic);
    this.answerCursor(cursor);
    return true;
  }

  private answerCursor(cursor: SyncCursor | undefined): void {
    const catchUp: SyncCatchUp = cursor
      ? catchUpSince(this.spaceId, cursor, (topic) => this.topics.has(topic))
      : { kind: "events", cursor: headSyncCursor(this.spaceId), events: [] };
    const timestamp = new Date().toISOString();

    if (catchUp.kind === "resync") {
      this.websocket.send(
        wsEncode(WsMsgType.Event, {
          resync: true,
          topics: [],
          events: [],
          timestamp,
          ...headSyncCursor(this.spaceId),
        }),
      );
      return;
    }

    this.websocket.send(
      wsEncode(WsMsgType.Event, {
        topics: catchUp.events.map(({ topic }) => topic),
        events: catchUp.events,
        timestamp,
        ...catchUp.cursor,
      }),
    );
  }

  state(): string[] {
    return [...this.topics];
  }

  restore(topics: string[]): void {
    for (const topic of topics) this.topics.add(topic);
  }

  close(): void {
    this.off();
  }

  async revalidate(): Promise<void> {
    const hasSpaceRole = this.spaceRoleResolver();
    for (const topic of [...this.topics]) {
      if ((await this.authorize(topic, hasSpaceRole)) !== "denied") continue;
      this.topics.delete(topic);
      appLogger.info("Dropped a realtime subscription that lost its access", {
        spaceId: this.spaceId,
        topic,
      });
    }
  }

  private forward(event: RealtimeEventEnvelope): void {
    if (event.spaceId !== this.spaceId) return;

    const matchedEvents = event.events.filter(({ topic }) => this.topics.has(topic));
    if (matchedEvents.length === 0) return;

    this.websocket.send(
      wsEncode(WsMsgType.Event, {
        topics: matchedEvents.map(({ topic }) => topic),
        events: matchedEvents,
        timestamp: event.timestamp,
        seq: event.seq,
        epoch: event.epoch,
      }),
    );
  }

  private async authorize(
    topic: string,
    hasSpaceRole: () => Promise<TopicAccess>,
  ): Promise<TopicAccess> {
    if (realtimeSpaceTopics.has(topic)) {
      return await hasSpaceRole();
    }

    if (isDocumentRealtimeTopic(topic)) {
      return this.documentAccess(topic.slice("document:".length));
    }

    if (isDocumentCommentsRealtimeTopic(topic)) {
      return this.documentAccess(topic.slice("document-comments:".length));
    }

    if (isSeriesRealtimeTopic(topic)) {
      const series = await invoke(this.spaceId, "series.get", {
        name: topic.slice("series:".length),
      });
      return series?.documentId
        ? this.documentAccess(series.documentId)
        : await hasSpaceRole();
    }

    if (isWorkflowRunRealtimeTopic(topic)) {
      return await hasSpaceRole();
    }

    return "denied";
  }

  private async documentAccess(documentId: string): Promise<TopicAccess> {
    try {
      await verifyAccess(
        this.services,
        this.spaceId,
        { type: ResourceType.DOCUMENT, id: documentId },
        this.userId,
        Permission.VIEWER,
      );
    } catch (error) {
      return isAccessDenied(error) ? "denied" : "unknown";
    }
    return "allowed";
  }

  private spaceRoleResolver(): () => Promise<TopicAccess> {
    let verdict: Promise<TopicAccess> | undefined;
    return () => {
      verdict ??= verifyAccess(
        this.services,
        this.spaceId,
        { type: ResourceType.SPACE, id: this.spaceId },
        this.userId,
        Permission.VIEWER,
      ).then(
        () => "allowed",
        (error) => (isAccessDenied(error) ? "denied" : "unknown"),
      );
      return verdict;
    };
  }
}
