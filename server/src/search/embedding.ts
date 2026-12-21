import type { Platform } from "#platform/platform.ts";

export async function embedText(platform: Platform, text: string): Promise<number[]> {
  const [embedding] = await platform.embedder.embed([text]);
  if (!embedding) {
    throw new Error("The embedder returned no vector");
  }
  return embedding;
}

export async function embedSearchQuery(
  platform: Platform,
  query: string,
): Promise<number[] | null> {
  try {
    return await embedText(platform, query.trim());
  } catch {
    return null;
  }
}

export function parseEmbedding(value: string | null | undefined): number[] | null {
  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => Number(item) || 0) : null;
  } catch {
    return null;
  }
}
