import type { ApiRouteHandler } from "#api/server/types.ts";
import { handleS3Request } from "#s3/handler.ts";

/**
 * S3 service root. ListBuckets is not supported; buckets are Vektor spaces.
 * @tag S3
 * @method GET
 */
export const ALL: ApiRouteHandler = (context) =>
  handleS3Request(context, { kind: "root", pattern: "/api/v1/s3" });
