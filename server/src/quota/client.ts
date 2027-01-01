import type { SettleTokens } from "@vektorapp/agent";
import { invoke } from "#core/client.ts";
import { type QuotaKey } from "./registry.ts";

export async function reserveQuota(
  spaceId: string,
  key: QuotaKey,
  amount: number,
): Promise<SettleTokens> {
  const input = Math.max(1, Math.ceil(amount));
  const { id } = await invoke(spaceId, "quota.reserve", { key, amount: input });
  let settled = false;
  return async (actualTokens?: number) => {
    if (settled) return;
    settled = true;
    await invoke(spaceId, "quota.settle", {
      id,
      actual: actualTokens === undefined ? undefined : Math.ceil(actualTokens),
    });
  };
}
