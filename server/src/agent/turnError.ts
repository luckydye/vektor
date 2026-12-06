import type { ChatMessage } from "#api/provider/types.ts";

export class AgentTurnError extends Error {
  constructor(
    message: string,
    readonly messages: ChatMessage[],
  ) {
    super(message);
  }
}
