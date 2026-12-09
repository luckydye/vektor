import { jsonResponse, requireUser, withApiErrorHandling } from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { onDeviceModel } from "#transcribe/on-device-assets.ts";

/**
 * `GET /api/v1/transcribe/on-device`
 *
 * Describes the model the editor may run locally. `available: false` means the
 * deployment did not configure one and dictation stays server-side.
 *
 * @tag Transcription
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    requireUser(context);

    const model = onDeviceModel();
    if (!model) return jsonResponse({ available: false });

    const query = `?v=${model.version}`;
    return jsonResponse({
      available: true,
      model: model.model,
      language: model.language,
      modelBytes: model.modelBytes,
      wasmUrl: `/api/v1/transcribe/on-device/wasm${query}`,
      modelUrl: `/api/v1/transcribe/on-device/model${query}`,
    });
  });
