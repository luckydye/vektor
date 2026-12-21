import type { ChatMessage } from "#ai/types.ts";

export class AgentTurnError extends Error {
  constructor(
    message: string,
    readonly messages: ChatMessage[],
  ) {
    super(message);
  }
}
