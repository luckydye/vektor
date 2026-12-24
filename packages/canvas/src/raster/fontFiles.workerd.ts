import bold from "#canvas-assets/fonts/Inter-Bold.ttf";
import boldItalic from "#canvas-assets/fonts/Inter-BoldItalic.ttf";
import italic from "#canvas-assets/fonts/Inter-Italic.ttf";
import regular from "#canvas-assets/fonts/Inter-Regular.ttf";
import semibold from "#canvas-assets/fonts/Inter-SemiBold.ttf";
import mono from "#canvas-assets/fonts/JetBrainsMono-Regular.ttf";
import type { FontFace } from "#canvas-lib/render/fonts.ts";

const FONT_FILES: Record<FontFace, ArrayBuffer> = {
  regular,
  italic,
  semibold,
  bold,
  boldItalic,
  mono,
} as unknown as Record<FontFace, ArrayBuffer>;

export const FONT_FACES = Object.keys(FONT_FILES) as FontFace[];

/** The bundler puts the fonts' bytes into the Worker. */
export async function readFont(face: FontFace): Promise<ArrayBuffer> {
  return FONT_FILES[face];
}
