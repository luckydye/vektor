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
