import type { SettleTokens } from "@vektorapp/agent";
import { invoke } from "#core/client.ts";
import type { Platform } from "#platform/platform.ts";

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
  platform: Platform,
  spaceId: string,
  inputTokens: number,
): Promise<SettleTokens> {
  const input = Math.max(1, Math.ceil(inputTokens));
  let id: number;
  try {
    ({ id } = await invoke(spaceId, "ai.reserveTokens", {
      inputTokens: input,
    }));
  } catch (error) {
    weeklyLimitError(error);
  }

  let settled = false;
  return async (actualTokens?: number) => {
    if (settled) return;
    settled = true;
    await invoke(spaceId, "ai.settleTokens", {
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
