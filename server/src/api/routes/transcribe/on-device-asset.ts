import { notFoundResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { onDeviceModel } from "#transcribe/on-device-assets.ts";

/**
 * `GET /api/v1/transcribe/on-device/{wasm,model}`
 *
 * Serves the engine and the model the browser runs. The URLs carry a version
 * query, so the response can be cached for good: a replaced model gets a new
 * URL. Streaming `Bun.file` keeps the 124 MB model out of the server's heap.
 *
 * @tag Transcription
 * @param asset `wasm` for the engine, `model` for the checkpoint
 * @media application/octet-stream
 * @status 200
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    requireUser(context);

    const asset = context.var.params.asset;
    if (asset !== "wasm" && asset !== "model") return notFoundResponse("Asset");

    const model = onDeviceModel();
    if (!model) return notFoundResponse("On-device model");

    const path = asset === "wasm" ? model.wasmPath : model.modelPath;
    const file = Bun.file(path);
    if (!(await file.exists())) return notFoundResponse("On-device model");

    return new Response(file, {
      headers: {
        "Content-Type":
          asset === "wasm" ? "application/wasm" : "application/octet-stream",
        "Content-Length": String(file.size),
        "Cache-Control": "private, max-age=31536000, immutable",
        ETag: `"${model.version}-${asset}"`,
      },
    });
  });
