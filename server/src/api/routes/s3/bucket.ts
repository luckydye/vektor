import type { ApiRouteHandler } from "#api/server/types.ts";
import { handleS3Request } from "#s3/handler.ts";

/**
 * HeadBucket for an existing space bucket.
 * @tag S3
 * @method HEAD
 */
/**
 * ListObjectsV2 for a space bucket (`list-type=2`; ListObjects v1, bucket configuration and management are unsupported).
 *
 * Supports `prefix`, `delimiter`, `max-keys` (0-1000), `continuation-token`, `start-after` and `encoding-type=url`.
 * @tag S3
 * @method GET
 * @query prefix Object key prefix.
 * @query delimiter Group keys into common prefixes at this delimiter.
 */
export const ALL: ApiRouteHandler = (context) =>
  handleS3Request(context, {
    kind: "bucket",
    pattern: "/api/v1/s3/[bucket]",
  });
