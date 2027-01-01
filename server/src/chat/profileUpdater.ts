import { callModel } from "@vektorapp/agent";
import { invoke } from "#core/client.ts";
import { resolveUserAIProvider } from "#integrations/aiProvider.ts";
import { providerFetch } from "#integrations/providerFetch.ts";
import { appLogger } from "#observability/logger.ts";
import { reserveQuota } from "#quota/client.ts";
import { quotaKeys } from "#quota/registry.ts";
import type { ModelAccess } from "#services/services.ts";

const IDLE_DELAY_MS = 10 * 60 * 1000;

const pendingUpdates = new Map<string, ReturnType<typeof setTimeout>>();

function pendingKey(spaceId: string, userId: string): string {
  return `${spaceId}:${userId}`;
}

export function scheduleProfileUpdate(
  services: ModelAccess,
  options: {
    spaceId: string;
    userId: string;
    session: { id: string; title: string; messages: unknown[] };
  },
): void {
  const key = pendingKey(options.spaceId, options.userId);
  const existing = pendingUpdates.get(key);
  if (existing !== undefined) clearTimeout(existing);

  const timer = setTimeout(() => {
    pendingUpdates.delete(key);
    runProfileUpdate(services, options).catch((err) => {
      appLogger.warn("User profile update failed", {
        spaceId: options.spaceId,
        userId: options.userId,
        error: err,
      });
    });
  }, IDLE_DELAY_MS);

  pendingUpdates.set(key, timer);
}

async function runProfileUpdate(
  services: ModelAccess,
  options: {
    spaceId: string;
    userId: string;
    session: { id: string; title: string; messages: unknown[] };
  },
): Promise<void> {
  let provider: Awaited<ReturnType<typeof resolveUserAIProvider>>;
  try {
    provider = await resolveUserAIProvider(
      services.fetch,
      options.spaceId,
      options.userId,
    );
  } catch {
    return;
  }
  const currentProfile = await invoke(options.spaceId, "preferences.profile", {
    userId: options.userId,
  });

  type DisplayMsg = { role: string; content?: string | null };
  const transcript = (options.session.messages as DisplayMsg[])
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-20)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content ?? ""}`)
    .join("\n\n")
    .slice(0, 2500);

  if (!transcript.trim()) return;

  const prompt =
    `You maintain a compact user profile used to personalize AI assistant responses.\n\n` +
    `Current profile:\n${currentProfile ?? "None"}\n\n` +
    `Recent chat session (id ${options.session.id}, title "${options.session.title}"):\n${transcript}\n\n` +
    `Update the profile. Rules:\n` +
    `- Max 250 words\n` +
    `- Capture: what they're building, stack/tools, communication style, preferred answer format/length/tone\n` +
    `- Replace stale info with newer signals; drop anything no longer relevant\n` +
    `- Be specific — only include signals that concretely help personalize future responses\n` +
    `- Cite the chat a fact came from inline, as a markdown link \`[few words on what was discussed](chat:<id>)\`; keep existing citations of facts you keep\n` +
    `- Return only the updated profile markdown, no commentary or wrapper text`;

  const { message } = await callModel({
    fetch: providerFetch(services, provider),
    provider,
    sessionId: options.session.id,
    messages: [{ role: "user", content: prompt }],
    tools: [],
    reserveTokens: (inputTokens) =>
      reserveQuota(options.spaceId, quotaKeys.aiWeeklyTokens, inputTokens),
  });

  const content = typeof message.content === "string" ? message.content.trim() : "";
  if (!content) return;

  await invoke(
    options.spaceId,
    "preferences.setProfile",
    { userId: options.userId, profile: content },
    { userId: options.userId },
  );
  appLogger.info("User profile updated", {
    spaceId: options.spaceId,
    userId: options.userId,
  });
}
