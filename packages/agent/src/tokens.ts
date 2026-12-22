import type { ChatMessage, ToolDefinition } from "./types.ts";

export function estimateTokens(value: unknown): number {
  return Math.ceil(JSON.stringify(value ?? "").length / 4);
}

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

export function estimateModelInput(
  messages: ChatMessage[],
  tools: ToolDefinition[],
): number {
  const withoutImages = messages.map((message) => ({ ...message, images: undefined }));
  const imageCount = messages.reduce(
    (sum, message) => sum + (message.images?.length ?? 0),
    0,
  );
  return estimateTokens({ messages: withoutImages, tools }) + imageCount * 1024;
}
