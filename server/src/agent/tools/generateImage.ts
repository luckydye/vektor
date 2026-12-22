import { type AgentTool, parseSSE } from "@vektorapp/agent";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";
import type { ImageProvider } from "#integrations/aiConfig.ts";

export function generateImage(
  provider: ImageProvider,
  config: ToolConfig,
): AgentTool {
  return {
    name: "generate_image",
    description:
      "Generate an image from a text prompt and upload it to the space. " +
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
    run: async (args, { signal }) => {
      const { prompt, size = "auto" } = args;
      if (typeof prompt !== "string" || !prompt.trim()) {
        throw new Error('generate_image "prompt" must be a non-empty string.');
      }
      if (typeof size !== "string" || !/^(auto|\d+x\d+)$/.test(size)) {
        throw new Error('generate_image "size" must be "auto" or "<width>x<height>".');
      }

      const { url, headers, body } = await imageRequest(provider, prompt, size);
      const response = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal,
        redirect: "manual",
      });
      if (!response.ok) {
        throw new Error(
          `Image generation failed (${response.status}): ${await response.text()}`,
        );
      }

      const bytes = await readImage(provider, response);
      const type = imageType(bytes);
      return await uploadFile(config, {
        filename: `generated-${Date.now()}.${type}`,
        bytes,
        contentType: `image/${type}`,
      });
    },
  };
}

type ImageRequest = {
  url: string;
  headers: Record<string, string>;
  body: string | FormData;
};

async function imageRequest(
  provider: ImageProvider,
  prompt: string,
  size: string,
): Promise<ImageRequest> {
  const json = (url: string, token: string, body: object): ImageRequest => ({
    url,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const { model } = provider;

  if (provider.provider === "integration") {
    return json(provider.url, await provider.accessToken(), {
      model,
      input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
      tools: [{ type: "image_generation", size, output_format: "png" }],
      tool_choice: { type: "image_generation" },
      stream: true,
      store: false,
    });
  }
  if (provider.provider === "openai") {
    return json(`${provider.baseUrl}/images/generations`, provider.apiKey, {
      model,
      prompt,
      ...(size === "auto" ? {} : { size }),
    });
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${provider.accountId}/ai/run/${model}`;
  const [width, height] = size === "auto" ? [] : size.split("x").map(Number);
  const input = { prompt, ...(width && height ? { width, height } : {}) };
  if (!model.startsWith("@cf/black-forest-labs/flux-2-")) {
    return json(url, provider.apiKey, input);
  }
  // FLUX.2 only accepts multipart input.
  const form = new FormData();
  for (const [name, value] of Object.entries(input)) form.set(name, String(value));
  return { url, headers: { Authorization: `Bearer ${provider.apiKey}` }, body: form };
}

async function readImage(
  provider: ImageProvider,
  response: Response,
): Promise<Buffer<ArrayBuffer>> {
  // Some Workers AI models answer with the image itself instead of JSON.
  if (response.headers.get("Content-Type")?.startsWith("image/")) {
    return Buffer.from(await response.arrayBuffer());
  }

  let image: unknown;
  if (provider.provider === "integration") {
    if (!response.body) throw new Error("The image provider returned no body.");
    for await (const chunk of parseSSE(response.body)) {
      const item = chunk.item as { type?: string; result?: unknown } | undefined;
      if (
        chunk.type === "response.output_item.done" &&
        item?.type === "image_generation_call"
      ) {
        image = item.result;
      }
    }
  } else if (provider.provider === "openai") {
    const { data } = (await response.json()) as { data?: { b64_json?: unknown }[] };
    image = data?.[0]?.b64_json;
  } else {
    const { result } = (await response.json()) as { result?: { image?: unknown } };
    image = result?.image;
  }
  if (typeof image !== "string" || !image) {
    throw new Error("The image provider returned no base64 image.");
  }
  return Buffer.from(image, "base64");
}

/** Read from the bytes, since base64 responses do not say which format they hold. */
function imageType(bytes: Buffer): "png" | "jpeg" | "webp" {
  if (bytes.toString("latin1", 0, 4) === "\x89PNG") return "png";
  if (bytes.toString("latin1", 0, 3) === "\xff\xd8\xff") return "jpeg";
  if (bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  throw new Error("The image provider returned an unsupported image format.");
}
