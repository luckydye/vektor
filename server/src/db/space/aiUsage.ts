import type { ChatMessage } from "#api/provider/types.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";

export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

/** OpenAI-shaped proxy requests can carry image data URLs inside nested content. */
export function estimateProxyInput(body: unknown): number {
  let images = 0;
  const json = JSON.stringify(body ?? {});
  const withoutImageData = json.replace(
    /data:image\/(?:jpeg|png|gif|webp);base64,[A-Za-z0-9+/=]+/g,
    () => {
      images += 1;
      return "[image]";
    },
  );
  return Math.ceil(withoutImageData.length / 4) + images * 1024;
}

/** Avoid charging base64 image bytes as though they were prompt text. */
export function estimateModelInput(messages: ChatMessage[], tools: unknown[]): number {
  const withoutImages = messages.map((message) => ({ ...message, images: undefined }));
  const imageCount = messages.reduce(
    (sum, message) => sum + (message.images?.length ?? 0),
    0,
  );
  return estimateTokens({ messages: withoutImages, tools }) + imageCount * 1024;
}

export function weekStart(date = new Date()): string {
  const utc = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  utc.setUTCDate(utc.getUTCDate() - ((utc.getUTCDay() + 6) % 7));
  return utc.toISOString().slice(0, 10);
}

interface AIUsage {
  weekStart: string;
  used: number;
  limit: number | null;
  maxLimit: number | null;
}

export async function getAIUsage(store: SpaceStore): Promise<AIUsage> {
  return invoke<AIUsage>(store, "ai.usage");
}

/** Store the space's weekly token budget. The caller checks it against {@link maxWeeklyAITokens}. */
export async function setAIWeeklyTokenLimit(
  store: SpaceStore,
  limit: number,
): Promise<void> {
  await invoke(store, "ai.setWeeklyTokenLimit", { limit });
}

const LIMIT_REACHED = /limit reached \(([\d,]+) \/ ([\d,]+) estimated tokens\)/i;

function weeklyLimitError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  const match = LIMIT_REACHED.exec(message);
  if (match) {
    throw new AIWeeklyLimitError(
      Number(match[2].replaceAll(",", "")),
      Number(match[1].replaceAll(",", "")),
    );
  }
  throw error;
}

export async function reserveAITokens(
  store: SpaceStore,
  inputTokens: number,
): Promise<(actualTokens?: number) => Promise<void>> {
  const input = Math.max(1, Math.ceil(inputTokens));
  let id: number;
  try {
    ({ id } = await invoke<{ id: number }>(store, "ai.reserveTokens", {
      inputTokens: input,
    }));
  } catch (error) {
    weeklyLimitError(error);
  }

  let settled = false;
  return async (actualTokens?: number) => {
    if (settled) return;
    settled = true;
    await invoke(store, "ai.settleTokens", {
      id,
      actualTokens: actualTokens === undefined ? undefined : Math.ceil(actualTokens),
    });
  };
}

export class AIWeeklyLimitError extends Error {
  constructor(
    readonly limit: number,
    readonly used: number,
  ) {
    super(
      `Weekly AI token limit reached (${used.toLocaleString()} / ${limit.toLocaleString()} estimated tokens).`,
    );
  }
}
