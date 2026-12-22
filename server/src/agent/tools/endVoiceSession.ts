import type { AgentTool } from "@vektorapp/agent";

export const endVoiceSession: AgentTool = {
  name: "end_voice_session",
  description:
    "End the voice conversation. REQUIRED whenever the user says goodbye in any language, " +
    "thanks and is done, or asks to stop. Put the short goodbye to say aloud in `goodbye`; " +
    "the session ends right after it is spoken. Without this call the microphone keeps " +
    "listening for another turn.",
  parameters: {
    type: "object",
    properties: {
      goodbye: {
        type: "string",
        description: "The short farewell to say aloud to the user, in their language.",
      },
    },
    required: ["goodbye"],
  },
  run({ goodbye }, { endTurn }) {
    endTurn(typeof goodbye === "string" ? goodbye.trim() : undefined);
    return "The voice session ended.";
  },
};
