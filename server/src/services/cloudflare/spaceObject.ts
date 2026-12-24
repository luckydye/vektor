import { DurableObject } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { forgetCanvasCommentReplies } from "#chat/commentReplies.ts";
import { forgetChatLoops } from "#chat/turns.ts";
import { CANVAS_SWEEP_INTERVAL_MS, canvasRoomSweep } from "#realtime/canvasRooms.ts";
import { evictSpaceSync } from "#realtime/spaceSync.ts";
import { serveRealtimeSocket } from "#realtime/websocket.ts";
import { startYRoomSweep } from "#realtime/yjsRooms.ts";
import { runSpaceWork } from "#services/spaceWork.ts";
import { prepareSpace, startSpace } from "#spaces/startup.ts";
import { every } from "#utils/every.ts";
import { answer, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";
import { ObjectSocket } from "./objectSocket.ts";
import { ObjectSql } from "./objectSql.ts";

const MIN_PASS_GAP_MS = 5_000;

/** Which start of a space's object is the current one in this isolate. */
const currentStarts = new Map<string, symbol>();

/** Holds one space: its database, and the server that answers for it. */
export class SpaceObject extends DurableObject {
  spaceId: string;
  core: RunningCore;
  nextWake = Number.POSITIVE_INFINITY;
  lastPassAt = 0;
  start = Symbol();
  sockets = new Set<ObjectSocket>();
  sweepCanvases: (graceMs?: number) => void;
  stopSweeps: (() => void) | undefined;

  constructor(ctx: DurableObjectState, env: DurableObject["env"]) {
    super(ctx, env);
    if (!ctx.id.name) throw new Error("A space's object is addressed by the space's ID");
    this.spaceId = ctx.id.name;
    // What an earlier start left in the isolate's memory is stale, and would wait on work that died.
    evictSpaceSync(this.spaceId);
    forgetChatLoops(this.spaceId);
    forgetCanvasCommentReplies(this.spaceId);
    currentStarts.set(this.spaceId, this.start);
    this.sweepCanvases = canvasRoomSweep(this.spaceId);
    this.core = {
      spaceId: this.spaceId,
      platform: openCore(new ObjectSql(ctx.storage), () => this.core),
      holdsSpace: () => this.holdsSpace(),
      wakeAt: (time) => this.wakeAt(time.getTime()),
    };
    void ctx.blockConcurrencyWhile(async () => {
      this.nextWake = (await ctx.storage.getAlarm()) ?? Number.POSITIVE_INFINITY;
      if (!this.holdsSpace()) return;
      await withCore(this.core, async () => {
        startSpace(services, this.spaceId, await prepareSpace(this.spaceId));
      });
    });
  }

  holdsSpace(): boolean {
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
    return withCore(this.core, async () =>
      new URL(request.url).pathname.startsWith("/events/") &&
      request.headers.get("Upgrade") === "websocket"
        ? this.connect(request)
        : answer(request),
    );
  }

  connect(request: Request): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    server.binaryType = "arraybuffer";
    server.accept();
    const socket = new ObjectSocket(
      server,
      () => currentStarts.get(this.spaceId) === this.start,
      () =>
        withCore(this.core, () => {
          session.end();
          this.sockets.delete(socket);
          if (this.sockets.size === 0) this.lastSocketClosed();
        }),
    );
    const session = serveRealtimeSocket(services, socket, request.headers, this.spaceId);
    this.sockets.add(socket);
    this.stopSweeps ??= this.startSweeps();
    server.addEventListener("message", ({ data }) =>
      withCore(this.core, () =>
        session.message(
          typeof data === "string"
            ? new TextEncoder().encode(data)
            : new Uint8Array(data),
        ),
      ),
    );
    server.addEventListener("close", () => socket.end());
    server.addEventListener("error", () => socket.end());
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The object is soon gone without sockets, and nothing would close its canvases later. */
  lastSocketClosed(): void {
    this.stopSweeps?.();
    this.stopSweeps = undefined;
    this.sweepCanvases(0);
  }

  startSweeps(): () => void {
    const stopRooms = startYRoomSweep();
    const stopCanvases = every(CANVAS_SWEEP_INTERVAL_MS, () => this.sweepCanvases());
    return () => {
      stopRooms();
      stopCanvases();
    };
  }

  async createSpace(
    name: string,
    slug: string,
    actor: string,
    grants?: string,
    preferences?: string,
  ): Promise<string> {
    if (this.holdsSpace()) throw new Error(`Space ${this.spaceId} already exists`);
    const { platform } = this.core;
    return platform.createSpace(this.spaceId, name, slug, actor, grants, preferences);
  }

  async openSpace(actor?: string) {
    if (!this.holdsSpace()) {
      throw new Error(`not found: Space database not found: ${this.spaceId}`);
    }
    return this.core.platform.space(this.spaceId, actor);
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
  ): Promise<string> {
    return (await this.openSpace(actor)).invoke(method, args);
  }

  async purge(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
