import type { ApiRouteHandler } from "#api/server/types.ts";
import { jobTokenJwks } from "#jobs/jobToken.ts";

/**
 * Job token key set
 *
 * The public keys job tokens are signed with, so a runner or any other service
 * can verify a job token this instance minted without a shared secret.
 *
 * @tag Discovery
 * @public
 */
export const GET: ApiRouteHandler = () => {
  const body = JSON.stringify(jobTokenJwks());
  return new Response(body, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=300",
      "Content-Type": "application/jwk-set+json",
    },
  });
};
