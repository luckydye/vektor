import boldPath from "#canvas-assets/fonts/Inter-Bold.ttf" with { type: "file" };
import boldItalicPath from "#canvas-assets/fonts/Inter-BoldItalic.ttf" with {
  type: "file",
};
import italicPath from "#canvas-assets/fonts/Inter-Italic.ttf" with { type: "file" };
import regularPath from "#canvas-assets/fonts/Inter-Regular.ttf" with { type: "file" };
import semiboldPath from "#canvas-assets/fonts/Inter-SemiBold.ttf" with { type: "file" };
import monoPath from "#canvas-assets/fonts/JetBrainsMono-Regular.ttf" with {
  type: "file",
};
import type { FontFace } from "#canvas-lib/render/fonts.ts";

const FONT_PATHS: Record<FontFace, string> = {
  regular: regularPath,
  italic: italicPath,
  semibold: semiboldPath,
  bold: boldPath,
  boldItalic: boldItalicPath,
  mono: monoPath,
};

export const FONT_FACES = Object.keys(FONT_PATHS) as FontFace[];

export function readFont(face: FontFace): Promise<ArrayBuffer> {
  return Bun.file(FONT_PATHS[face]).arrayBuffer();
}
