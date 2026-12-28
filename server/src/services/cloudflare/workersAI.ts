import { env } from "cloudflare:workers";
import type { AgentFetch } from "@vektorapp/agent";

/** Always asks for the raw response: the binding keeps the options of its latest call, which would reach calls still under way. */
export function runWorkersAI(
  model: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  return env.AI.run(model, input, { returnRawResponse: true, signal });
}

/** Answers a chat completion with a model the account itself runs, so no key is involved. */
export const fetchWorkersAI: AgentFetch = async (_url, { body, signal }) => {
  if (typeof body !== "string") throw new Error("Workers AI takes a JSON body");
  const { model, ...input } = JSON.parse(body);
  const response = await runWorkersAI(model, input, signal ?? undefined);
  if (response.status !== 429) return response;

  const text = await response.text();
  const headers = new Headers(response.headers);
  // The free allocation is used up until midnight UTC, which only the message says.
  if (text.includes("daily free allocation")) {
    headers.set(
      "retry-after",
      new Date(new Date().setUTCHours(24, 0, 0, 0)).toUTCString(),
    );
  }
  return new Response(text, { status: 429, headers });
};
