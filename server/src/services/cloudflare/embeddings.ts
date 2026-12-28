import { runWorkersAI } from "./workersAI.ts";

export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";

/** About what the model reads of a text; it takes 512 tokens. */
const MAX_CHARS = 2_000;

export async function embed(texts: string[]): Promise<number[][]> {
  const response = await runWorkersAI(EMBEDDING_MODEL, {
    text: texts.map((text) => text.slice(0, MAX_CHARS)),
    pooling: "cls",
  });
  if (!response.ok) {
    throw new Error(`Workers AI ${response.status}: ${await response.text()}`);
  }
  const { data } = (await response.json()) as { data?: number[][] };
  if (!data) throw new Error("Workers AI sent no vectors");
  return data;
}
