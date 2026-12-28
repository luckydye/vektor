/** The part of the Workers runtime used here; its full types would replace the DOM's everywhere. */
declare module "cloudflare:workers" {
  import type {
    D1Database,
    DurableObjectNamespace,
    DurableObjectState,
    ImagesBinding,
    R2Bucket,
    SendEmail,
  } from "@cloudflare/workers-types";
  import type { JobObject } from "#services/cloudflare/jobObject.ts";
  import type { SpaceObject } from "#services/cloudflare/spaceObject.ts";

  interface Bindings {
    /** Only as it is called here: the full type knows each model, but not the DOM's `AbortSignal`. */
    AI: {
      run(
        model: string,
        input: Record<string, unknown>,
        options: { returnRawResponse: true; signal?: AbortSignal },
      ): Promise<Response>;
    };
    DB: D1Database;
    EMAIL: SendEmail;
    FILES: R2Bucket;
    IMAGES: ImagesBinding;
    JOBS: DurableObjectNamespace<JobObject & Rpc.DurableObjectBranded>;
    SPACES: DurableObjectNamespace<SpaceObject & Rpc.DurableObjectBranded>;
  }

  export const env: Bindings;

  export abstract class DurableObject {
    protected ctx: DurableObjectState;
    protected env: Bindings;
    constructor(ctx: DurableObjectState, env: Bindings);
  }
}

declare const WebSocketRequestResponsePair: typeof import("@cloudflare/workers-types").WebSocketRequestResponsePair;

declare const WebSocketPair: new () => {
  0: import("@cloudflare/workers-types").WebSocket;
  1: import("@cloudflare/workers-types").WebSocket;
};

interface ResponseInit {
  webSocket?: import("@cloudflare/workers-types").WebSocket;
}

declare module "*.wasm" {
  const module: WebAssembly.Module;
  // biome-ignore lint/style/noDefaultExport: matches the runtime module shape
  export default module;
}
