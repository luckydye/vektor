import { type DurableObjectState } from "@cloudflare/workers-types";
import { DurableObject } from "cloudflare:workers";
import { runSpaceWork } from "#services/spaceWork.ts";
import { prepareSpace, startSpace } from "#spaces/startup.ts";
import { answer, services } from "./app.ts";
import { openCore, type RunningCore, withCore } from "./core.ts";
import { ObjectSql } from "./objectSql.ts";

const MIN_PASS_GAP_MS = 5_000;

/** Holds one space: its database, and the server that answers for it. */
export class SpaceObject extends DurableObject {
  spaceId: string;
  core: RunningCore;
  nextWake = Number.POSITIVE_INFINITY;
  lastPassAt = 0;

  constructor(ctx: DurableObjectState, env: DurableObject["env"]) {
    super(ctx, env);
    if (!ctx.id.name) throw new Error("A space's object is addressed by the space's ID");
    this.spaceId = ctx.id.name;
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
    return withCore(this.core, () => answer(request));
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
