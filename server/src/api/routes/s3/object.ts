import type { ApiRouteHandler } from "#api/server/types.ts";
import { handleS3Request } from "#s3/handler.ts";

/**
 * GetObject, including single-range requests. Requires SigV4 header or presigned query authentication.
 * @tag S3
 * @method GET
 * @media any
 */
/**
 * HeadObject.
 * @tag S3
 * @method HEAD
 */
/**
 * PutObject. Streams the request body, supports UNSIGNED-PAYLOAD, SHA-256 verification and unsigned aws-chunked trailers.
 * @tag S3
 * @method PUT
 * @body binary
 */
/**
 * DeleteObject. Idempotent; object versioning is not supported.
 * @tag S3
 * @method DELETE
 * @status 204
 */
export const ALL: ApiRouteHandler = (context) =>
  handleS3Request(context, {
    kind: "object",
    pattern: "/api/v1/s3/[bucket]/[...path]",
  });
