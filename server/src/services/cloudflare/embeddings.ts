import { env } from "cloudflare:workers";

export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";

/** About what the model reads of a text; it takes 512 tokens. */
const MAX_CHARS = 2_000;

export async function embed(texts: string[]): Promise<number[][]> {
  const answer = await env.AI.run(EMBEDDING_MODEL, {
    text: texts.map((text) => text.slice(0, MAX_CHARS)),
    pooling: "cls",
  });
  if (!("data" in answer) || !answer.data) throw new Error("Workers AI sent no vectors");
  return answer.data;
}
