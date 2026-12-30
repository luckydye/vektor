import {
  badRequestResponse,
  forbiddenResponse,
  notFoundResponse,
  parseFormBody,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { isNoAuthMode } from "#config";
import { deleteUserAvatar, saveUserAvatar } from "#db/userAvatars.ts";
import { appLogger } from "#observability/logger.ts";
import { currentUserResponse } from "./me.ts";

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_FALLBACK_BYTES = 300 * 1024;
const AVATAR_SIZE = 256;
const AVATAR_QUALITY = 85;

function detectImageType(bytes: Buffer): string | null {
  if (bytes.byteLength < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  // AVIF: ....ftypavif or ....ftypavis
  if (bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = bytes.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") {
      return "image/avif";
    }
  }

  return null;
}

/**
 * Upload or replace the caller's profile image
 *
 * @tag Users
 * @body
 * @response #/components/schemas/CurrentUser
 */
export const PUT: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    if (isNoAuthMode()) {
      throw forbiddenResponse("Profile editing is not available in no-auth mode");
    }

    const form = await parseFormBody(context.req.raw);
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) {
      throw badRequestResponse("An image file is required");
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      throw badRequestResponse("Image file must be smaller than 5 MB");
    }

    const rawBytes = Buffer.from(await file.arrayBuffer());
    const detectedType = detectImageType(rawBytes);
    if (!detectedType) {
      throw badRequestResponse(
        "Only PNG, JPEG, WebP, GIF, and AVIF images are supported",
      );
    }

    let storedBytes: Buffer | null = null;
    let storedContentType = "image/webp";

    try {
      storedBytes = await context.var.services.imageTransformer.transform(rawBytes, {
        w: AVATAR_SIZE,
        h: AVATAR_SIZE,
        format: "webp",
        quality: AVATAR_QUALITY,
      });
    } catch (error) {
      appLogger.warn("Avatar image transform failed", { userId: user.id, error });
    }

    if (!storedBytes) {
      if (rawBytes.byteLength > MAX_FALLBACK_BYTES) {
        throw badRequestResponse("Image file must be smaller than 300 KB");
      }
      storedBytes = rawBytes;
      storedContentType = detectedType;
    }

    const { url } = await saveUserAvatar(
      context.var.services.authDb,
      user.id,
      storedContentType,
      storedBytes,
    );

    const result = await context.var.services.identity.updateProfile(
      user.id,
      { image: url },
      context.var.requestHeaders,
    );
    if (!result) {
      await deleteUserAvatar(context.var.services.authDb, user.id);
      throw notFoundResponse("User");
    }

    return currentUserResponse(context, result.user, result.setCookies);
  }, "Failed to upload profile image");

/**
 * Remove the caller's profile image
 *
 * @tag Users
 * @response #/components/schemas/CurrentUser
 */
export const DELETE: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const user = requireUser(context);
    if (isNoAuthMode()) {
      throw forbiddenResponse("Profile editing is not available in no-auth mode");
    }

    const result = await context.var.services.identity.updateProfile(
      user.id,
      { image: null },
      context.var.requestHeaders,
    );
    if (!result) {
      throw notFoundResponse("User");
    }

    await deleteUserAvatar(context.var.services.authDb, user.id);

    return currentUserResponse(context, result.user, result.setCookies);
  }, "Failed to remove profile image");
