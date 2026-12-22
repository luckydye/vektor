import { type AgentTool, parseSSE } from "@vektorapp/agent";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";

export function generateImage(
  provider: ImageGenerationProvider,
  config: ToolConfig,
): AgentTool {
  return {
    name: "generate_image",
    description:
      "Generate an image from a text prompt with ChatGPT and upload it to the space. " +
      "Returns the upload's url; embed it in a document or show it to the user with markdown ![alt](url).",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Detailed description of the image." },
        size: {
          type: "string",
          enum: ["1024x1024", "1536x1024", "1024x1536", "auto"],
          description: "Image dimensions (default auto).",
        },
      },
      required: ["prompt"],
    },
    run: async (args, { signal }) =>
      await uploadFile(config, {
        filename: `generated-${Date.now()}.png`,
        bytes: await requestImage(provider, args, signal),
        contentType: "image/png",
      }),
  };
}

type ImageGenerationProvider = {
  url: string;
  model: string;
  accessToken: () => Promise<string>;
};

async function requestImage(
  provider: ImageGenerationProvider,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Buffer<ArrayBuffer>> {
  const { prompt, size = "auto" } = args as { prompt: unknown; size?: unknown };
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new Error('generate_image "prompt" must be a non-empty string.');
  }
  if (typeof size !== "string") {
    throw new Error('generate_image "size" must be a string.');
  }

  const response = await fetch(provider.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${await provider.accessToken()}`,
    },
    body: JSON.stringify({
      model: provider.model,
      input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
      tools: [{ type: "image_generation", size, output_format: "png" }],
      tool_choice: { type: "image_generation" },
      stream: true,
      store: false,
    }),
    signal,
    redirect: "manual",
  });
  if (!response.ok || !response.body) {
    throw new Error(`chatgpt ${response.status}: ${await response.text()}`);
  }

  let image: string | undefined;
  for await (const chunk of parseSSE(response.body)) {
    const item = chunk.item as { type?: string; result?: unknown } | undefined;
    if (
      chunk.type === "response.output_item.done" &&
      item?.type === "image_generation_call" &&
      typeof item.result === "string"
    ) {
      image = item.result;
    }
  }
  if (!image) throw new Error("ChatGPT returned no image.");
  return Buffer.from(image, "base64");
}
