import type { ApiRouteHandler } from "#api/server/types.ts";
import { jobTokenJwks } from "#jobs/jobToken.ts";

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
