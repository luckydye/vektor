import { RESUME_NOTE, resumeChatTurns } from "#chat/turns.ts";
import { invoke } from "#core/client.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";

/** Has to finish before the space takes requests; returns the chats whose answer was cut short. */
export async function prepareSpace(spaceId: string): Promise<string[]> {
  const interrupted = await invoke(spaceId, "chat.restoreInterrupted", {
    note: RESUME_NOTE,
  });
  await invoke(spaceId, "canvas.migrate");
  return interrupted;
}

/** Sets off a space's own work once the API answers, since resumed chats call it. */
export function startSpace(
  services: Services,
  spaceId: string,
  interrupted: string[],
): void {
  services.spaceHost.at(spaceId, new Date());
  resumeInterruptedChats(services, spaceId, interrupted);
}

export function resumeInterruptedChats(
  services: Services,
  spaceId: string,
  interrupted: string[],
): void {
  resumeChatTurns(services, spaceId, interrupted).catch((error) => {
    appLogger.error("Resuming chat rounds failed", { spaceId, error });
  });
}
