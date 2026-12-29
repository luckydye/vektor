import type { AgentTool } from "@vektorapp/agent";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

/** An integration the person has not connected yet, and where they do. */
export type ConnectOffer = {
  provider: string;
  label: string;
  url: string;
  /** Who the conversation shows a Connect button; without one they need the url. */
  userId?: string;
};

export const CONNECT_INTEGRATION = "connect_integration";

function runConnectIntegration(offers: ConnectOffer[], args: Record<string, unknown>) {
  const provider = expectString(args, "provider");
  const offer = offers.find((candidate) => candidate.provider === provider);
  if (!offer) throw new Error(`${provider} is not an integration to connect.`);
  if (!offer.userId) {
    return { ...offer, note: "Give them the url as a link, then end your turn." };
  }
  return {
    provider,
    label: offer.label,
    userId: offer.userId,
    note: "They see a Connect button now. End your turn; you hear from them once they connected.",
  };
}

export const connectIntegration = (offers: ConnectOffer[]): AgentTool => ({
  name: CONNECT_INTEGRATION,
  description:
    "Let the person connect their own account of a service, when what they ask for needs it. " +
    `Not connected yet: ${offers.map(({ provider, label }) => `${label} (\`${provider}\`)`).join(", ")}. ` +
    "The service's tools become available in the turn after they connected.",
  parameters: {
    type: "object",
    properties: {
      provider: { type: "string", enum: offers.map((offer) => offer.provider) },
    },
    required: ["provider"],
  },
  run: (args) => runConnectIntegration(offers, args),
});

export const connectIntegrationTool: VektorTool = {
  name: CONNECT_INTEGRATION,
  description:
    "Let the person connect their own account of a service, when what they ask for needs it. " +
    "The service's tools become available in the turn after they connected.",
  inputSchema: (config) => ({
    type: "object",
    properties: {
      provider: {
        type: "string",
        enum: (config.connectOffers ?? []).map((offer) => offer.provider),
      },
    },
    required: ["provider"],
  }),
  available: (config) => Boolean(config.connectOffers?.length),
  run: (args, config) => runConnectIntegration(config.connectOffers ?? [], args),
};
