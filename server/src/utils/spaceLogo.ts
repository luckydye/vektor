import { hexToHsl, hslToHex } from "./color.ts";

/** The color, lifted if it is too dark to draw lines with on a dark ground. */
export function lineColor(color: string): string {
  const [hue, saturation, lightness] = hexToHsl(color);
  return hslToHex(hue, saturation, Math.max(lightness, 0.55));
}

/**
 * The color a new space starts with, another one each minute. From teal through blue and
 * red to amber, as the greens and yellows between turn out neon.
 */
export function spaceColorAt(time: number): string {
  const minute = Math.floor(time / 60_000);
  // Multiples of an irrational number spread evenly, so neighboring minutes lie far apart.
  const between = (low: number, high: number, factor: number) =>
    low + ((minute * factor) % 1) * (high - low);
  return hslToHex(
    between(150, 405, 0.618034) % 360,
    between(0.5, 0.7, 0.754878),
    between(0.42, 0.55, 0.56984),
  );
}

/** The logo a new space gets unless one is uploaded: a compass in the space's color. */
export function compassLogo(brandColor: string): string {
  const [hue, saturation] = hexToHsl(brandColor);
  const line = lineColor(brandColor);
  const glow = hslToHex(hue, saturation * 0.35, 0.2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><defs><linearGradient id="tile" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${glow}"/><stop offset="1" stop-color="#161619"/></linearGradient></defs><rect width="100" height="100" fill="url(#tile)"/><g fill="none" stroke="${line}" stroke-linecap="round" stroke-linejoin="round"><circle cx="50" cy="50" r="24" stroke-width="3"/><path stroke-width="2.5" d="M50 18v14M50 68v14M18 50h14M68 50h14"/><path stroke-width="1.5" opacity=".6" d="m33 33 5 5M62 62l5 5M33 67l5-5M62 38l5-5"/><path stroke-width="2.5" d="M64 36 54.5 54.5 36 64l9.5-18.5z"/></g><path fill="${line}" d="M64 36 54.5 54.5l-9-9z"/></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
