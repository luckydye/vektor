import { env } from "cloudflare:workers";
import type { ImageOutputOptions } from "@cloudflare/workers-types";
import type { ImageTransformer } from "#services/services.ts";

function streamOf(bytes: Buffer) {
  return new Blob([new Uint8Array(bytes)]).stream() as never;
}

export const objectImageTransformer: ImageTransformer = {
  async transform(input, { w, h, format, quality }) {
    const output = format
      ? `image/${format}`
      : (await env.IMAGES.info(streamOf(input))).format;
    const result = await env.IMAGES.input(streamOf(input))
      .transform({ width: w || undefined, height: h || undefined, fit: "scale-down" })
      .output({
        format: output as ImageOutputOptions["format"],
        // For a PNG it would mean fewer colours.
        quality: output === "image/png" ? undefined : quality,
        anim: false,
      });
    return Buffer.from(await result.response().arrayBuffer());
  },

  async metadata(input) {
    const info = await env.IMAGES.info(streamOf(input));
    if (!("width" in info)) throw new Error(`An ${info.format} image has no size`);
    return {
      width: info.width,
      height: info.height,
      format: info.format.replace("image/", ""),
    };
  },
};
