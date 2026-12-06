import { openSpaceStore } from "#db/client/store.ts";
import { listExtensions } from "#db/space/extensions.ts";
import type { Platform } from "#platform/platform.ts";

export interface IntegrationAgentCommand {
  extensionId: string;
  providerId: string;
  name: string;
  jobId: string;
  entry: string;
}

export interface IntegrationAgentSurface {
  instructions: string[];
  commands: IntegrationAgentCommand[];
}

export async function getIntegrationAgentSurface(
  platform: Platform,
  spaceId: string,
  connectedProviders: string[],
): Promise<IntegrationAgentSurface> {
  if (connectedProviders.length === 0) return { instructions: [], commands: [] };

  const extensions = await listExtensions(await openSpaceStore(platform, spaceId));
  const surface: IntegrationAgentSurface = { instructions: [], commands: [] };
  const claimed = new Set<string>();

  for (const extension of extensions) {
    for (const integration of extension.manifest.integrations ?? []) {
      if (!connectedProviders.includes(integration.id) || claimed.has(integration.id)) {
        continue;
      }
      claimed.add(integration.id);

      const agent = integration.agent;
      if (agent?.instructions) surface.instructions.push(agent.instructions);

      const entry = extension.manifest.jobs?.find(
        (job) => job.id === agent?.command?.jobId,
      )?.entry;
      if (agent?.command && entry) {
        surface.commands.push({
          extensionId: extension.id,
          providerId: integration.id,
          name: agent.command.name,
          jobId: agent.command.jobId,
          entry,
        });
      }
    }
  }

  return surface;
}
