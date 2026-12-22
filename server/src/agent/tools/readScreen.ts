import type { AgentTool, ChatImage } from "@vektorapp/agent";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadedImage } from "#agent/toolkit/uploads.ts";

/** What the phone's assistant overlay saw behind it: visible text and a screenshot. */
export type ScreenContext = {
  text?: string;
  image?: { mediaType: ChatImage["mediaType"]; data: string };
};

const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/jpeg": "jpg",
};

export function readScreen(screen: ScreenContext, config: ToolConfig): AgentTool {
  return {
    name: "read_screen",
    description:
      "See what is on the user's phone screen right now (the app behind the assistant overlay): " +
      "its visible text and a screenshot. Call it when the request refers to what the user is " +
      "looking at, such as 'what does this say', 'this page', or 'add this to Vektor'.",
    parameters: { type: "object", properties: {} },
    async run() {
      const text = screen.text?.trim();
      if (!screen.image) {
        return text
          ? `The user's phone screen. Visible text:\n${text}`
          : "The user's screen has no readable content; the app on it blocks screen capture.";
      }
      const { mediaType, data } = screen.image;
      return await uploadedImage(config, {
        filename: `screen-${Date.now()}.${IMAGE_EXTENSIONS[mediaType]}`,
        bytes: Buffer.from(data, "base64"),
        mediaType,
        description: `The user's phone screen.${text ? ` Visible text:\n${text}` : ""}`,
      });
    },
  };
}
