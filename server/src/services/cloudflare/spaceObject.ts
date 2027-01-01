import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState, WebSocket } from "@cloudflare/workers-types";
import { forgetCanvasCommentReplies } from "#chat/commentReplies.ts";
import { forgetEventTriggers } from "#chat/eventTriggers.ts";
import { forgetChatLoops } from "#chat/turns.ts";
import { canvasRoomSweep } from "#realtime/canvasRooms.ts";
import { evictSpaceSync, spaceSync } from "#realtime/spaceSync.ts";
import { sweepIdleYRooms } from "#realtime/yjsRooms.ts";
import { runSpaceWork } from "#services/spaceWork.ts";
import { prepareSpace, resumeInterruptedChats, startSpace } from "#spaces/startup.ts";
import { answer, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";
import { ObjectConnections } from "./objectConnections.ts";
import { ObjectSql } from "./objectSql.ts";
import { ObjectRoomStore } from "./roomStore.ts";

const MIN_PASS_GAP_MS = 5_000;

/** Holds one space: its database, and the server that answers for it. */
export class SpaceObject extends DurableObject {
  spaceId: string;
  core: RunningCore;
  nextWake = Number.POSITIVE_INFINITY;
  lastPassAt = 0;
  /** A deleted space keeps its data until it is purged, but does nothing anymore. */
  archived = false;
  connections: ObjectConnections;
  sweepCanvases: (graceMs?: number) => void;

  constructor(ctx: DurableObjectState, env: DurableObject["env"]) {
    super(ctx, env);
    if (!ctx.id.name) throw new Error("A space's object is addressed by the space's ID");
    this.spaceId = ctx.id.name;
    // What an earlier start left in the isolate's memory is stale, and would wait on work that died.
    evictSpaceSync(this.spaceId);
    forgetChatLoops(this.spaceId);
    forgetCanvasCommentReplies(this.spaceId);
    forgetEventTriggers(this.spaceId);
    this.sweepCanvases = canvasRoomSweep(this.spaceId);
    // The object is soon gone without sockets, and nothing would close its canvases later.
    this.connections = new ObjectConnections(ctx, services, this.spaceId, () =>
      this.sweepCanvases(0),
    );
    this.core = {
      spaceId: this.spaceId,
      platform: openCore(new ObjectSql(ctx.storage), () => this.core),
      holdsSpace: () => this.holdsSpace(),
      wakeAt: (time) => this.wakeAt(time.getTime()),
      tick: () => this.tick(),
    };
    void ctx.blockConcurrencyWhile(async () => {
      this.archived = (await ctx.storage.get<boolean>("archived")) ?? false;
      this.nextWake = (await ctx.storage.getAlarm()) ?? Number.POSITIVE_INFINITY;
      if (!this.holdsSpace()) return;
      await withCore(this.core, () => this.startUp());
    });
  }

  async startUp(): Promise<void> {
    const rooms = this.keepRooms();
    const resumed = await this.connections.resume();
    const { yRooms, canvasRooms } = spaceSync(this.spaceId);
    rooms.prune(new Set([...yRooms.keys(), ...canvasRooms.keys()]));
    const interrupted = await prepareSpace(this.spaceId);
    // With sockets still open it only slept, so its next pass is already set.
    if (resumed) resumeInterruptedChats(services, this.spaceId, interrupted);
    else startSpace(services, this.spaceId, interrupted);
  }

  keepRooms(): ObjectRoomStore {
    const rooms = new ObjectRoomStore(this.ctx.storage.sql);
    spaceSync(this.spaceId).roomStore = rooms;
    return rooms;
  }

  tick(): void {
    if (!this.connections.tick(Date.now())) return;
    sweepIdleYRooms();
    this.sweepCanvases();
  }

  holdsSpace(): boolean {
    if (this.archived) return false;
    const tables = this.ctx.storage.sql.exec(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'space_metadata'",
    );
    return tables.toArray().length > 0;
  }

  wakeAt(time: number): void {
    const at = Math.max(time, this.lastPassAt + MIN_PASS_GAP_MS);
    if (at >= this.nextWake) return;
    this.nextWake = at;
    void this.ctx.storage.setAlarm(at);
  }

  async alarm(): Promise<void> {
    this.nextWake = Number.POSITIVE_INFINITY;
    this.lastPassAt = Date.now();
    if (!this.holdsSpace()) return;
    const next = await withCore(this.core, () =>
      runSpaceWork(services, this.spaceId, new Date()),
    );
    if (next) this.wakeAt(next.getTime());
  }

  fetch(request: Request): Promise<Response> {
    return withCore(this.core, async () => {
      this.tick();
      return new URL(request.url).pathname.startsWith("/events/") &&
        request.headers.get("Upgrade")?.toLowerCase() === "websocket"
        ? this.connect(request)
        : answer(request);
    });
  }

  async connect(request: Request): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair();
    await this.connections.accept(server, request.headers);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, data: ArrayBuffer | string): Promise<void> {
    await withCore(this.core, () => {
      this.tick();
      return this.connections.message(socket, data);
    });
  }

  webSocketClose(socket: WebSocket): void {
    withCore(this.core, () => this.connections.end(socket));
  }

  webSocketError(socket: WebSocket): void {
    withCore(this.core, () => this.connections.end(socket));
  }

  async createSpace(
    name: string,
    slug: string,
    actor: string,
    preferences?: string,
    limits?: string,
  ): Promise<string> {
    if (this.holdsSpace()) throw new Error(`Space ${this.spaceId} already exists`);
    const { platform } = this.core;
    const space = await platform.createSpace(
      this.spaceId,
      name,
      slug,
      actor,
      preferences,
      limits,
    );
    this.keepRooms();
    return space;
  }

  async openSpace(actor?: string, limits?: string) {
    if (!this.holdsSpace()) {
      throw new Error(`not found: Space database not found: ${this.spaceId}`);
    }
    return this.core.platform.space(this.spaceId, actor, limits);
  }

  async readSpace(): Promise<string | null> {
    return (await (await this.openSpace()).read()) ?? null;
  }

  async updateSpace(
    actor: string | undefined,
    name: string,
    slug: string,
    preferences?: string,
  ): Promise<string | null> {
    return (await (await this.openSpace(actor)).update(name, slug, preferences)) ?? null;
  }

  async invokeCore(
    actor: string | undefined,
    method: string,
    args?: string,
    limits?: string,
  ): Promise<string> {
    return (await this.openSpace(actor, limits)).invoke(method, args);
  }

  async archive(): Promise<void> {
    await this.ctx.storage.put("archived", true);
    await this.ctx.storage.deleteAlarm();
    withCore(this.core, () => this.connections.closeAll());
    this.archived = true;
  }

  async purge(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
